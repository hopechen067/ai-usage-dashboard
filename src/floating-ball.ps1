param(
  [int]$Port = 4321
)

$ErrorActionPreference = 'Stop'

# 1. 确保临时目录有效且指向用户可写路径，防止普通用户权限下 Add-Type 编译失败 (未能找到源文件 / CS0016)
$localTemp = [System.IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'Temp')
if (-not [string]::IsNullOrEmpty($localTemp)) {
  if (-not (Test-Path $localTemp)) {
    try { New-Item -ItemType Directory -Path $localTemp -Force | Out-Null } catch {}
  }
  if (Test-Path $localTemp) {
    $env:TEMP = $localTemp
    $env:TMP = $localTemp
    [Environment]::SetEnvironmentVariable('TEMP', $localTemp, 'Process')
    [Environment]::SetEnvironmentVariable('TMP', $localTemp, 'Process')
  }
}

# 2. 自动检测并补全 Node.js 路径，防止系统 PATH 损坏或未包含 Node 时拉起后台服务失败
function Get-NodeExecutable {
  $cmd = Get-Command "node" -ErrorAction SilentlyContinue
  if ($cmd -and (Test-Path $cmd.Source)) { return $cmd.Source }
  $candidates = @(
    "C:\Program Files\nodejs\node.exe",
    "C:\Program Files (x86)\nodejs\node.exe",
    (Join-Path $env:LOCALAPPDATA "Programs\node\node.exe"),
    (Join-Path $env:APPDATA "npm\node.exe")
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) {
      $nodeDir = Split-Path -Parent $c
      if ($env:PATH -notmatch [regex]::Escape($nodeDir)) {
        $env:PATH = "$nodeDir;$env:PATH"
      }
      return $c
    }
  }
  return "node"
}
$script:nodeExe = Get-NodeExecutable

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $scriptDir
$serverScript = Join-Path $scriptDir 'server.mjs'

function Test-BackendHealth([int]$TargetPort = $Port, [int]$TimeoutMs = 1500) {
  try {
    $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$TargetPort/api/health")
    $req.Method = "GET"
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.Proxy = $null
    $resp = $req.GetResponse()
    $ok = ([int]$resp.StatusCode -eq 200)
    $resp.Close()
    return $ok
  } catch {
    return $false
  }
}

try {

# Ensure single instance using a Local EventWaitHandle + Mutex
$wakeEventName = "Local\AiUsageFloatingBallWakeEvent_$Port"
$mutexName = "Local\AiUsageFloatingBallMutex_$Port"

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
  if ((Test-Path $serverScript) -and -not (Test-BackendHealth $Port 1200)) {
    try {
      Start-Process -FilePath $script:nodeExe -ArgumentList "`"$serverScript`"" -WorkingDirectory $rootDir -WindowStyle Hidden | Out-Null
    } catch {}
  }
  try {
    $evt = [System.Threading.EventWaitHandle]::OpenExisting($wakeEventName)
    $evt.Set() | Out-Null
  } catch {}
  exit 0
}

$wakeEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, $wakeEventName)

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class Win32WindowHelper {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;

    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TOOLWINDOW = 0x00000080;

    public static void MakeToolWindow(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
        if ((exStyle & WS_EX_TOOLWINDOW) == 0) {
            SetWindowLong(hWnd, GWL_EXSTYLE, exStyle | WS_EX_TOOLWINDOW);
        }
    }

    public static void KeepOnTop(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}
"@

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $scriptDir
$dataDir = Join-Path $rootDir 'data'
if (-not (Test-Path $dataDir)) {
  New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}
$stateFile = Join-Path $dataDir 'widget_state.json'
$uiJsonPath = Join-Path $scriptDir 'floating-ball-ui.json'
$serverScript = Join-Path $scriptDir 'server.mjs'

$uiTextRaw = [System.IO.File]::ReadAllText($uiJsonPath, [System.Text.Encoding]::UTF8)
$UI = $uiTextRaw | ConvertFrom-Json

# Load persisted widget state
$state = @{
  dockMode = 'taskbar'
  taskbarLeft = 152
  left = -1
  top = -1
  pinned = $false
  showRemaining = $true
  theme = 'dark'
  opacityIndex = 0
}
$opacityLevels = @(1.0, 0.85, 0.65)

if (Test-Path $stateFile) {
  try {
    $saved = [System.IO.File]::ReadAllText($stateFile, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($saved.dockMode -eq 'float' -or $saved.dockMode -eq 'taskbar') { $state.dockMode = [string]$saved.dockMode }
    if ($null -ne $saved.taskbarLeft -and [double]$saved.taskbarLeft -ge 0) { $state.taskbarLeft = [double]$saved.taskbarLeft }
    if ($null -ne $saved.left) { $state.left = [double]$saved.left }
    if ($null -ne $saved.top) { $state.top = [double]$saved.top }
    if ($null -ne $saved.pinned) { $state.pinned = [bool]$saved.pinned }
    if ($null -ne $saved.showRemaining) { $state.showRemaining = [bool]$saved.showRemaining }
    if ($saved.theme -eq 'light' -or $saved.theme -eq 'dark') { $state.theme = [string]$saved.theme }
    if ($null -ne $saved.opacityIndex) {
      $idx = [int]$saved.opacityIndex
      if ($idx -ge 0 -and $idx -lt $opacityLevels.Count) { $state.opacityIndex = $idx }
    }
  } catch {}
}

function Save-WidgetState {
  try {
    $json = $state | ConvertTo-Json -Depth 3
    [System.IO.File]::WriteAllText($stateFile, $json, [System.Text.Encoding]::UTF8)
  } catch {}
}

function New-Brush([string]$hex) {
  return [System.Windows.Media.BrushConverter]::new().ConvertFromString($hex)
}

function New-LinearBrush([double]$x1, [double]$y1, [double]$x2, [double]$y2, [array]$stops) {
  $lgb = New-Object System.Windows.Media.LinearGradientBrush
  $lgb.StartPoint = New-Object System.Windows.Point($x1, $y1)
  $lgb.EndPoint = New-Object System.Windows.Point($x2, $y2)
  foreach ($s in $stops) {
    $col = [System.Windows.Media.ColorConverter]::ConvertFromString($s[1])
    $lgb.GradientStops.Add((New-Object System.Windows.Media.GradientStop($col, [double]$s[0])))
  }
  $lgb.Freeze()
  return $lgb
}

function Format-Tokens([double]$n) {
  if ($n -ge 1000000) { return ("{0:N2}M" -f ($n / 1000000.0)) }
  if ($n -ge 1000) { return ("{0:N1}K" -f ($n / 1000.0)) }
  return ("{0:N0}" -f $n)
}

function Format-ResetCountdown([string]$isoStr, [int]$turns) {
  if ([string]::IsNullOrWhiteSpace($isoStr)) {
    if ($turns -le 0) { return $UI.noUsage }
    return "--"
  }
  try {
    $target = [DateTimeOffset]::Parse($isoStr).ToLocalTime()
    $now = [DateTimeOffset]::Now
    $diff = $target - $now
    if ($diff.TotalSeconds -le 0) { return $UI.expired }
    if ($diff.TotalDays -ge 1.0) {
      $d = [int][Math]::Floor($diff.TotalDays)
      $h = $diff.Hours
      return "$($UI.resetIn)${d}d ${h}h"
    }
    if ($diff.TotalHours -ge 1.0) {
      $h = [int][Math]::Floor($diff.TotalHours)
      $m = $diff.Minutes
      return "$($UI.resetIn)${h}h ${m}m"
    }
    $m = [Math]::Max(1, [int][Math]::Ceiling($diff.TotalMinutes))
    return "$($UI.resetIn)${m}m"
  } catch {
    return "--"
  }
}

# Build the three views from the same ordered list of quota pools.
$pools = [ordered]@{ C = 'claude'; O = 'gpt'; G = 'agy-gemini'; TP = 'agy-tp' }
$poolNames = @{ C = 'Claude'; O = 'GPT'; G = 'Gemini'; TP = '3P' }
$script:visiblePools = @($pools.Keys)
$windowBase = @"
xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
WindowStyle="None" AllowsTransparency="True" Background="Transparent"
Topmost="True" ShowInTaskbar="False" ResizeMode="NoResize" ShowActivated="False"
FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="12" Foreground="{DynamicResource Ink}"
UseLayoutRounding="True" TextOptions.TextFormattingMode="Display"
"@

function New-MiniMeters([string]$prefix) {
  foreach ($id in $pools.Keys) {
@"
<StackPanel x:Name="${prefix}Item$id" Width="82" Margin="6,3" VerticalAlignment="Center">
  <Grid>
    <TextBlock x:Name="${prefix}Label$id" Text="$($poolNames[$id])" Foreground="{DynamicResource Accent$id}" FontWeight="SemiBold"/>
    <TextBlock x:Name="${prefix}Text$id" Text="—" HorizontalAlignment="Right" FontWeight="SemiBold"/>
  </Grid>
  <Border Background="{DynamicResource Track}" Height="4" CornerRadius="2" Margin="0,4,0,0">
    <Border x:Name="${prefix}Fill$id" HorizontalAlignment="Left" Width="0" CornerRadius="2"/>
  </Border>
</StackPanel>
"@
  }
}

$ballXaml = @"
<Window $windowBase Width="528" Height="44">
  <Border x:Name="BallRoot" TextElement.Foreground="{DynamicResource Ink}" BorderThickness="1.25" Background="{DynamicResource Surface}" BorderBrush="{DynamicResource GlassRim}" Cursor="SizeAll">
    <Border x:Name="BallInnerRim" BorderThickness="1" BorderBrush="{DynamicResource GlassInnerEdge}">
      <Viewbox StretchDirection="DownOnly">
        <Grid>
          <StackPanel x:Name="TaskbarLayoutGrid" Orientation="Horizontal" Margin="11,2">
            <Ellipse x:Name="TbStatusDot" Width="7" Height="7" Fill="{DynamicResource Muted}" Margin="0,0,7,0"/>
            <StackPanel Width="109" VerticalAlignment="Center">
              <DockPanel>
                <TextBlock x:Name="TbMode" DockPanel.Dock="Right" VerticalAlignment="Center" FontSize="10" Foreground="{DynamicResource Muted}" Margin="3,0,2,0"/>
                <Viewbox StretchDirection="DownOnly" HorizontalAlignment="Left" Height="18">
                  <TextBlock x:Name="TbTodayCost" Text="—" FontSize="15" FontWeight="Bold"/>
                </Viewbox>
              </DockPanel>
              <Viewbox StretchDirection="DownOnly" HorizontalAlignment="Left" Height="15">
                <TextBlock x:Name="TbTodayTurns" Text="$($UI.syncing)" FontSize="11" Foreground="{DynamicResource Muted}"/>
              </Viewbox>
            </StackPanel>
            <Border x:Name="TbDivider" Width="1" Margin="5,6,6,6" Background="{DynamicResource Divider}"/>
            $(New-MiniMeters 'Tb')
          </StackPanel>
          <StackPanel x:Name="FloatLayoutGrid" Visibility="Collapsed" Margin="11,8">
            <Grid Width="188" Height="28">
              <StackPanel Orientation="Horizontal">
                <Ellipse x:Name="StatusDot" Width="8" Height="8" Fill="{DynamicResource Muted}" Margin="5,0,6,0"/>
                <TextBlock x:Name="BallLabel" Text="今日" VerticalAlignment="Center" Foreground="{DynamicResource Muted}"/>
              </StackPanel>
              <Viewbox HorizontalAlignment="Right" StretchDirection="DownOnly" MaxWidth="124" Margin="0,0,5,0">
                <TextBlock x:Name="BallTodayCost" Text="—" FontSize="20" FontWeight="Bold"/>
              </Viewbox>
            </Grid>
            <TextBlock x:Name="BallTodayTurns" Margin="5,0,5,3" Text="$($UI.syncing)" Foreground="{DynamicResource Muted}"/>
            <Border x:Name="BallDivider" Height="1" Margin="5,4" Background="{DynamicResource Divider}"/>
            <UniformGrid x:Name="FloatMeters" Columns="2">
              $(New-MiniMeters 'Mini')
            </UniformGrid>
          </StackPanel>
        </Grid>
      </Viewbox>
    </Border>
  </Border>
</Window>
"@

function New-HudCards {
  foreach ($id in $pools.Keys) {
    $meters = foreach ($period in '5H','7D') {
      $key = "$id$period"
@"
<Border x:Name="Box$key" Background="Transparent" Padding="6,0" ToolTip="右键同步重置时间">
  <StackPanel>
    <Grid>
      <TextBlock x:Name="Title$key" Text="$period" Foreground="{DynamicResource Muted}"/>
      <TextBlock x:Name="Pct$key" Text="—" HorizontalAlignment="Right" FontWeight="SemiBold"/>
    </Grid>
    <Border Background="{DynamicResource Track}" Height="5" CornerRadius="2.5" Margin="0,5">
      <Border x:Name="Fill$key" HorizontalAlignment="Left" Width="0" CornerRadius="2.5"/>
    </Border>
    <DockPanel TextElement.Foreground="{DynamicResource Muted}">
      <TextBlock x:Name="Reset$key" DockPanel.Dock="Right"/>
      <TextBlock x:Name="Meta$key" TextTrimming="CharacterEllipsis" Margin="0,0,4,0"/>
    </DockPanel>
  </StackPanel>
</Border>
"@
    }
@"
<Border x:Name="Card$id" Background="{DynamicResource Panel}" BorderBrush="{DynamicResource PanelBorder}" BorderThickness="1" CornerRadius="16" Margin="0,7,0,0" Padding="9,9,9,10">
  <StackPanel>
    <DockPanel Margin="6,0,6,6">
      <TextBlock Text="$($poolNames[$id])" Foreground="{DynamicResource Accent$id}" FontSize="13.5" FontWeight="Bold"/>
      <TextBlock x:Name="Plan$id" Margin="12,0,0,0" VerticalAlignment="Center" Foreground="{DynamicResource Muted}" FontSize="11.5" TextAlignment="Right" TextTrimming="CharacterEllipsis"/>
    </DockPanel>
    <UniformGrid Columns="2">$meters</UniformGrid>
  </StackPanel>
</Border>
"@
  }
}

$hudXaml = @"
<Window $windowBase SizeToContent="Height" Width="422">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Foreground" Value="{DynamicResource Ink}"/>
      <Setter Property="Background" Value="{DynamicResource BtnBg}"/>
      <Setter Property="BorderBrush" Value="{DynamicResource BtnRim}"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Margin" Value="2.5"/>
      <Setter Property="Height" Value="30"/>
      <Setter Property="FontSize" Value="11.5"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Frame" CornerRadius="15" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="Frame" Property="Background" Value="{DynamicResource BtnBgHover}"/>
                <Setter TargetName="Frame" Property="BorderBrush" Value="{DynamicResource BtnRimHover}"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="Frame" Property="Opacity" Value="0.72"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Border TextElement.Foreground="{DynamicResource Ink}" CornerRadius="24" BorderThickness="1.25" Background="{DynamicResource Surface}" BorderBrush="{DynamicResource GlassRim}">
    <Border CornerRadius="22.75" BorderThickness="1" BorderBrush="{DynamicResource GlassInnerEdge}" Padding="13,11,13,12">
      <ScrollViewer VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Disabled">
        <StackPanel>
          <DockPanel Margin="2,0,0,9">
            <Button x:Name="BtnCloseHud" DockPanel.Dock="Right" Width="28" Height="28" Content="×" FontSize="15" Margin="0"/>
            <Grid x:Name="HudHeaderBar" Background="Transparent" Cursor="SizeAll">
              <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                <Border Width="22" Height="22" CornerRadius="7" Background="{DynamicResource LogoBg}" Margin="0,0,8,0">
                  <Viewbox Width="15" Height="15">
                    <Canvas Width="32" Height="32">
                      <Line X1="5" Y1="19" X2="5" Y2="13" Stroke="{DynamicResource LogoFg}" StrokeThickness="3.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
                      <Line X1="12" Y1="25" X2="12" Y2="7" Stroke="{DynamicResource LogoFg}" StrokeThickness="3.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
                      <Line X1="19" Y1="21" X2="19" Y2="11" Stroke="{DynamicResource LogoFg}" StrokeThickness="3.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
                      <Line X1="26" Y1="17" X2="26" Y2="15" Stroke="{DynamicResource LogoFg}" StrokeThickness="3.8" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
                    </Canvas>
                  </Viewbox>
                </Border>
                <TextBlock Text="$($UI.hudTitle)" FontWeight="Bold" FontSize="15.5" VerticalAlignment="Center"/>
              </StackPanel>
              <TextBlock x:Name="SyncText" Text="$($UI.syncing)" Margin="0,0,10,0" FontSize="11.5" VerticalAlignment="Center" HorizontalAlignment="Right"/>
            </Grid>
          </DockPanel>
          <Border Background="{DynamicResource Summary}" BorderBrush="{DynamicResource SummaryBorder}" BorderThickness="1" CornerRadius="16" Padding="14,11">
            <StackPanel>
              <Grid>
                <TextBlock Text="$($UI.todayTitle)" Foreground="{DynamicResource Muted}" FontSize="11.5"/>
                <TextBlock x:Name="HudTodayMeta" HorizontalAlignment="Right" Foreground="{DynamicResource Muted}" FontSize="11.5"/>
              </Grid>
              <DockPanel Margin="0,2,0,8">
                <TextBlock x:Name="HudTodaySaved" DockPanel.Dock="Right" VerticalAlignment="Center" Foreground="{DynamicResource AccentO}" FontWeight="SemiBold"/>
                <Viewbox StretchDirection="DownOnly" HorizontalAlignment="Left" Height="34">
                  <TextBlock x:Name="HudTodayCost" Text="—" FontSize="26" FontWeight="Bold"/>
                </Viewbox>
              </DockPanel>
              <UniformGrid Columns="3">
                $(foreach ($name in 'Claude','Gpt','Agy') {
                  "<StackPanel><TextBlock Text='$($UI.("today$name"))' Foreground='{DynamicResource Muted}' FontSize='11'/><TextBlock x:Name='ValToday$name' Text='—' FontWeight='SemiBold' FontSize='14'/></StackPanel>"
                })
              </UniformGrid>
            </StackPanel>
          </Border>
          $(New-HudCards)
          <UniformGrid Columns="4" Margin="-2.5,9,-2.5,0">
            <Button x:Name="BtnDockToggle"/>
            <Button x:Name="BtnModeToggle"/>
            <Button x:Name="BtnPinToggle"/>
            <Button x:Name="BtnOpacity"/>
            <Button x:Name="BtnThemeToggle" Content="$($UI.btnTheme)"/>
            <Button x:Name="BtnRefreshNow" Content="$($UI.btnRefresh)"/>
            <Button x:Name="BtnOpenWeb" Content="$($UI.btnWeb)" Foreground="{DynamicResource AccentO}"/>
            <Button x:Name="BtnExitApp" Content="$($UI.btnExit)"/>
          </UniformGrid>
          <TextBlock Text="$($UI.footerHint)" Margin="0,8,0,0" FontSize="10.5" HorizontalAlignment="Center" Foreground="{DynamicResource Muted}"/>
        </StackPanel>
      </ScrollViewer>
    </Border>
  </Border>
</Window>
"@

function Read-WidgetWindow([xml]$markup, $controls) {
  $window = [Windows.Markup.XamlReader]::Load([System.Xml.XmlNodeReader]::new($markup))
  foreach ($node in $markup.SelectNodes('//*[@*[local-name()="Name"]]')) {
    $name = $node.GetAttribute('x:Name')
    $controls[$name] = $window.FindName($name)
  }
  return $window
}

$ctrlBall = @{}
$ctrlHud = @{}
$ballWin = Read-WidgetWindow $ballXaml $ctrlBall
$hudWin = Read-WidgetWindow $hudXaml $ctrlHud


function Update-ButtonsState {
  if ($state.showRemaining) {
    $ctrlHud.BtnModeToggle.Content = $UI.btnModeRem
  } else {
    $ctrlHud.BtnModeToggle.Content = $UI.btnModeUsed
  }

  $ctrlHud.BtnPinToggle.Content = if ($state.pinned) { $UI.btnPinOn } else { $UI.btnPinOff }
  $ctrlHud.BtnPinToggle.BorderBrush = if ($state.pinned) { $hudWin.Resources['AccentO'] } else { $hudWin.Resources['BtnRim'] }
  $ctrlHud.BtnPinToggle.Background = if ($state.pinned) { $hudWin.Resources['BtnActiveBg'] } else { $hudWin.Resources['BtnBg'] }
  $ctrlHud.BtnDockToggle.Content = if ($state.dockMode -eq 'taskbar') { $UI.btnDockFloat } else { $UI.btnDockTaskbar }

  $opPct = [int][Math]::Round($opacityLevels[$state.opacityIndex] * 100)
  $ctrlHud.BtnOpacity.Content = "$($UI.opacityLabel)${opPct}%"
  $ballWin.Opacity = $opacityLevels[$state.opacityIndex]
  $hudWin.Opacity = [Math]::Min(1.0, $opacityLevels[$state.opacityIndex] + 0.08)
}

function Apply-Theme {
  $isLight = ($state.theme -eq 'light')
  $colors = if ($isLight) {
    @{
      Ink='#111318'; Muted='#525866'; Divider='#1C0F172A'; Track='#180F172A'
      Edge='#260F172A'; Panel='#B8FFFFFF'; PanelBorder='#200F172A'; SummaryBorder='#2A008974'
      LogoBg='#16181D'; LogoFg='#FAFAFA'
      AccentC='#CE602F'; AccentO='#008974'; AccentG='#3569D9'; AccentTP='#8252C8'; Warning='#905200'; Error='#AC2334'
    }
  } else {
    @{
      Ink='#FAFAFA'; Muted='#A8AEBC'; Divider='#20FFFFFF'; Track='#20FFFFFF'
      Edge='#2AFFFFFF'; Panel='#D40D0E12'; PanelBorder='#18FFFFFF'; SummaryBorder='#24FFFFFF'
      LogoBg='#F2F4F8'; LogoFg='#090A0D'
      AccentC='#FFA070'; AccentO='#51DBBD'; AccentG='#7DA8FF'; AccentTP='#BA94FF'; Warning='#FFC15B'; Error='#FF8993'
    }
  }

  $richBrushes = if ($isLight) {
    @{
      Surface        = New-LinearBrush 0 0 0 1 @(@(0.0,'#EEFAFBFD'), @(0.55,'#EEF2F6FB'), @(1.0,'#F2E9EFF7'))
      GlassRim       = New-LinearBrush 0 0 1 1 @(@(0.0,'#FFFFFFFF'), @(0.16,'#C4C4E6FF'), @(0.42,'#44FFFFFF'), @(0.68,'#38FFFFFF'), @(0.86,'#A4D8C6FF'), @(1.0,'#F4FFFFFF'))
      GlassInnerEdge = New-LinearBrush 0 0 0 1 @(@(0.0,'#D8FFFFFF'), @(0.16,'#00FFFFFF'), @(0.84,'#00FFFFFF'), @(1.0,'#68FFFFFF'))
      Summary        = New-LinearBrush 0 0 1 1 @(@(0.0,'#DCEDF9F5'), @(0.42,'#D4F7FAFD'), @(1.0,'#CCF0F4FA'))
      BtnBg          = New-LinearBrush 0 0 0 1 @(@(0.0,'#B2FFFFFF'), @(1.0,'#88EDF2F8'))
      BtnBgHover     = New-LinearBrush 0 0 0 1 @(@(0.0,'#ECFFFFFF'), @(1.0,'#C8F3F7FC'))
      BtnActiveBg    = New-LinearBrush 0 0 0 1 @(@(0.0,'#24008974'), @(1.0,'#12008974'))
      BtnRim         = New-LinearBrush 0 0 1 1 @(@(0.0,'#E0FFFFFF'), @(0.42,'#220F172A'), @(1.0,'#98FFFFFF'))
      BtnRimHover    = New-LinearBrush 0 0 1 1 @(@(0.0,'#FFFFFFFF'), @(0.50,'#55008974'), @(1.0,'#D8FFFFFF'))
    }
  } else {
    @{
      Surface        = New-LinearBrush 0 0 0 1 @(@(0.0,'#EC14151A'), @(0.45,'#F2090A0D'), @(1.0,'#F6020203'))
      GlassRim       = New-LinearBrush 0 0 1 1 @(@(0.0,'#C2FFFFFF'), @(0.14,'#42B0DEFF'), @(0.38,'#15FFFFFF'), @(0.66,'#11FFFFFF'), @(0.86,'#30CEB8FF'), @(1.0,'#74FFFFFF'))
      GlassInnerEdge = New-LinearBrush 0 0 0 1 @(@(0.0,'#32FFFFFF'), @(0.14,'#00FFFFFF'), @(0.86,'#00FFFFFF'), @(1.0,'#16FFFFFF'))
      Summary        = New-LinearBrush 0 0 1 1 @(@(0.0,'#DE11221F'), @(0.42,'#D80E1015'), @(1.0,'#DC090A0D'))
      BtnBg          = New-LinearBrush 0 0 0 1 @(@(0.0,'#19FFFFFF'), @(1.0,'#0BFFFFFF'))
      BtnBgHover     = New-LinearBrush 0 0 0 1 @(@(0.0,'#2EFFFFFF'), @(1.0,'#16FFFFFF'))
      BtnActiveBg    = New-LinearBrush 0 0 0 1 @(@(0.0,'#2651DBBD'), @(1.0,'#1051DBBD'))
      BtnRim         = New-LinearBrush 0 0 1 1 @(@(0.0,'#54FFFFFF'), @(0.40,'#12FFFFFF'), @(1.0,'#30FFFFFF'))
      BtnRimHover    = New-LinearBrush 0 0 1 1 @(@(0.0,'#AAFFFFFF'), @(0.45,'#38FFFFFF'), @(1.0,'#6CFFFFFF'))
    }
  }

  foreach ($name in $colors.Keys) {
    [System.Windows.Media.Brush]$brush = New-Brush $colors[$name]
    $brush.Freeze()
    $ballWin.Resources[$name] = $brush
    $hudWin.Resources[$name] = $brush
  }
  foreach ($name in $richBrushes.Keys) {
    [System.Windows.Media.Brush]$rBrush = $richBrushes[$name]
    $ballWin.Resources[$name] = $rBrush
    $hudWin.Resources[$name] = $rBrush
  }
  Update-ButtonsState
  Update-SyncStatus
}

function Get-TaskbarTop {
  $bottom = [System.Windows.SystemParameters]::WorkArea.Bottom
  $screenH = [System.Windows.SystemParameters]::PrimaryScreenHeight
  return [Math]::Min($screenH - $ballWin.Height, $bottom + [Math]::Round(($screenH - $bottom - $ballWin.Height) / 2))
}

function Apply-DockMode {
  $wa = [System.Windows.SystemParameters]::WorkArea
  $screenW = [System.Windows.SystemParameters]::PrimaryScreenWidth
  $hudWin.MaxHeight = [Math]::Max(100.0, $wa.Height - 16)
  $count = $script:visiblePools.Count
  $divider = if ($count) { 'Visible' } else { 'Collapsed' }
  $ctrlBall.TbDivider.Visibility = $divider
  $ctrlBall.BallDivider.Visibility = $divider
  $ctrlBall.FloatMeters.Visibility = $divider
  $ctrlBall.FloatMeters.Rows = [Math]::Max(1.0, [Math]::Ceiling($count / 2))
  foreach ($id in $pools.Keys) {
    $visibility = if ($script:visiblePools -contains $id) { 'Visible' } else { 'Collapsed' }
    $ctrlBall["MiniItem$id"].Visibility = $visibility
    $ctrlBall["TbItem$id"].Visibility = $visibility
    $ctrlHud["Card$id"].Visibility = $visibility
  }
  if ($state.dockMode -eq 'taskbar') {
    $height = [System.Windows.SystemParameters]::PrimaryScreenHeight - $wa.Bottom
    $ballWin.Height = if ($height -ge 26) { [Math]::Min(42.0, $height) } else { 42 }
    $ballWin.Width = [Math]::Min($screenW - 8, [Math]::Ceiling((155 + 94 * $count) * $ballWin.Height / 42))
    $ctrlBall.BallRoot.CornerRadius = [Windows.CornerRadius]::new(20)
    $ctrlBall.BallInnerRim.CornerRadius = [Windows.CornerRadius]::new(18.75)
    $ctrlBall.TaskbarLayoutGrid.Visibility = 'Visible'
    $ctrlBall.FloatLayoutGrid.Visibility = 'Collapsed'
    $ballWin.Left = [Math]::Max(4.0, [Math]::Min($state.taskbarLeft, $screenW - $ballWin.Width - 4))
    $ballWin.Top = Get-TaskbarTop
  } else {
    $ballWin.Width = 216
    $ballWin.Height = if ($count) { 80 + 30 * [Math]::Ceiling($count / 2) } else { 68 }
    $ctrlBall.BallRoot.CornerRadius = [Windows.CornerRadius]::new(22)
    $ctrlBall.BallInnerRim.CornerRadius = [Windows.CornerRadius]::new(20.75)
    $ctrlBall.TaskbarLayoutGrid.Visibility = 'Collapsed'
    $ctrlBall.FloatLayoutGrid.Visibility = 'Visible'
    if ($state.left -lt 0 -or $state.top -lt 0) {
      $state.left = $wa.Right - $ballWin.Width - 24
      $state.top = $wa.Top + 72
    }
    $ballWin.Left = [Math]::Max($wa.Left + 4, [Math]::Min($state.left, $wa.Right - $ballWin.Width - 4))
    $ballWin.Top = [Math]::Max($wa.Top + 4, [Math]::Min($state.top, $wa.Bottom - $ballWin.Height - 4))
  }
  Update-ButtonsState
  $hudWin.Content.InvalidateMeasure()
  if ($hudWin.IsVisible) {
    $hudWin.UpdateLayout()
    Update-HudPosition
  }
}


function Update-HudPosition {
  $wa = [System.Windows.SystemParameters]::WorkArea
  $bLeft = $ballWin.Left
  $bTop = $ballWin.Top
  $bW = $ballWin.ActualWidth
  if ($bW -le 0) { $bW = $ballWin.Width }
  $bH = $ballWin.ActualHeight
  if ($bH -le 0) { $bH = $ballWin.Height }

  $hW = $hudWin.ActualWidth
  if ($hW -le 0) { $hW = $hudWin.Width }
  $hH = $hudWin.ActualHeight
  if ($hH -le 0) { $hH = 415 }

  if ($state.dockMode -eq 'taskbar') {
    $targetLeft = [Math]::Max($wa.Left + 8, [Math]::Min($bLeft + 6, $wa.Right - $hW - 8))
    $targetTop = [Math]::Max($wa.Top + 8, $bTop - $hH - 4)
  } else {
    # Horizontal alignment: if ball is on right half of screen, align right edges; otherwise align left edges
    if (($bLeft + ($bW / 2)) -gt ($wa.Left + ($wa.Width / 2))) {
      $targetLeft = $bLeft + $bW - $hW
    } else {
      $targetLeft = $bLeft
    }
    $targetLeft = [Math]::Max($wa.Left + 8, [Math]::Min($targetLeft, $wa.Right - $hW - 8))

    # Vertical alignment: place below ball unless near bottom edge
    if (($bTop + $bH + $hH + 4) -le $wa.Bottom) {
      $targetTop = $bTop + $bH + 4
    } elseif ($bTop - $hH - 4 -lt $wa.Top -and $wa.Width -gt ($bW + $hW + 24)) {
      $targetLeft = if ($bLeft + $bW + $hW + 12 -le $wa.Right) { $bLeft + $bW + 4 } else { $bLeft - $hW - 4 }
      $targetTop = [Math]::Max($wa.Top + 8, [Math]::Min($bTop, $wa.Bottom - $hH - 8))
    } else {
      $targetTop = [Math]::Max($wa.Top + 8, $bTop - $hH - 4)
    }
  }

  $hudWin.Left = $targetLeft
  $hudWin.Top = $targetTop
}

function Show-HudPanel {
  Update-Countdowns
  Update-HudPosition
  if ($hudWin.Visibility -ne [System.Windows.Visibility]::Visible) {
    $hudWin.Show()
    Update-HudPosition
  }
}

function Hide-HudPanel {
  if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible) {
    $hudWin.Hide()
  }
}

function Set-SevenDayResetMeta([string]$key, [string]$baseTitle, $sevenDayObj) {
  $titleCtrl = $ctrlHud["Title$key"]
  $boxCtrl = $ctrlHud["Box$key"]
  if ($null -eq $titleCtrl -or $null -eq $sevenDayObj) { return }
  $ri = $sevenDayObj.resetInfo
  $mode = if ($null -ne $ri) { [string]$ri.mode } else { 'natural' }
  $srcLabel = if ($null -ne $sevenDayObj.resetSourceLabel) { [string]$sevenDayObj.resetSourceLabel } else { '自动追踪' }
  if ($mode -eq 'in_cycle') {
    $titleCtrl.Text = "$baseTitle $($UI.resetTagInCycle)"
    if ($null -ne $boxCtrl) {
      $boxCtrl.ToolTip = "自动识别周内重置（自然重置时间不变）`n来源: $srcLabel`n有效起算: $($sevenDayObj.cycleStartAt)`n官方重置: $($sevenDayObj.resetsAt)`n右键可立即强制同步官方最新重置时间"
    }
  } elseif ($mode -eq 'recalculate') {
    $titleCtrl.Text = "$baseTitle $($UI.resetTagRecalc)"
    if ($null -ne $boxCtrl) {
      $boxCtrl.ToolTip = "自动识别新重置周期`n来源: $srcLabel`n新周期起算: $($sevenDayObj.cycleStartAt)`n官方重置: $($sevenDayObj.resetsAt)`n右键可立即强制同步官方最新重置时间"
    }
  } else {
    $titleCtrl.Text = $baseTitle
    if ($null -ne $boxCtrl) {
      $boxCtrl.ToolTip = "官方自动追踪 (7天滚动)`n来源: $srcLabel`n起算: $($sevenDayObj.cycleStartAt)`n官方重置: $($sevenDayObj.resetsAt)`n右键可立即强制同步官方最新重置时间"
    }
  }
}

$script:syncState = 'syncing'
$script:lastSnapshot = $null
$script:lastSync = ''
$script:quotaSignal = 'AccentO'

function Update-SyncStatus {
  $color = $script:quotaSignal
  $caption = '今日'
  $status = "已同步  $script:lastSync"
  if ($script:syncState -ne 'online') {
    $color = 'Warning'
    $caption = $UI.($script:syncState)
    $status = $caption
    if ($script:lastSync) { $status += "  ·  上次同步 $script:lastSync" }
  }
  $brush = $ballWin.Resources[$color]
  $ctrlHud.SyncText.Text = $status
  $ctrlHud.SyncText.Foreground = if ($script:syncState -eq 'online') { $ballWin.Resources['AccentO'] } else { $brush }
  $ctrlBall.BallLabel.Text = $caption
  $ctrlBall.TbStatusDot.Fill = $brush
  $ctrlBall.StatusDot.Fill = $brush
  $ctrlBall.BallRoot.ToolTip = $status
  $ctrlBall.TbTodayTurns.Text = if ($script:syncState -eq 'online') { $script:todayMeta } else { $caption }
}

function Update-Countdowns {
  foreach ($id in $script:visiblePools) {
    foreach ($period in '5H','7D') {
      $control = $ctrlHud["Reset$id$period"]
      $window = $control.Tag
      if ($null -ne $window) {
        $control.Text = Format-ResetCountdown $window.resetsAt $window.turns
      }
    }
  }
}

function Render-Snapshot($snap) {
  if ($null -eq $snap) { return }
  $selection = $snap.settings.visibleSubscriptions
  $active = @($pools.Keys | Where-Object { $null -eq $selection -or $selection -contains $pools[$_] })
  if (($active -join ',') -ne ($script:visiblePools -join ',')) {
    $script:visiblePools = $active
    Apply-DockMode
  }

  $ts = $snap.todayStats
  $cost = ('${0:N2}' -f [double]$ts.combined.costUsd)
  $script:todayMeta = "$($ts.combined.turns)轮 · $(Format-Tokens $ts.combined.totalTokens) Tok"
  $ctrlBall.BallTodayCost.Text = $cost
  $ctrlBall.TbTodayCost.Text = $cost
  $mode = if (-not $active.Count) { '' } elseif ($state.showRemaining) { '剩余' } else { '已用' }
  $ctrlBall.TbMode.Text = $mode
  $ctrlBall.BallTodayTurns.Text = if ($mode) { "$script:todayMeta · $mode" } else { $script:todayMeta }
  $ctrlHud.HudTodayCost.Text = $cost
  $ctrlHud.HudTodayMeta.Text = $script:todayMeta
  $ctrlHud.HudTodaySaved.Text = ('缓存省 ${0:N2}' -f [double]$ts.combined.cacheSavingsUsd)
  $ctrlHud.ValTodayClaude.Text = ('${0:N2}' -f [double]$ts.claude.costUsd)
  $ctrlHud.ValTodayGpt.Text = ('${0:N2}' -f [double]$ts.gpt.costUsd)
  $ctrlHud.ValTodayAgy.Text = ('${0:N2}' -f [double]$ts.antigravity.costUsd)

  $quota = $snap.quotaStatus
  $groups = @{ C=$quota.claude; O=$quota.gpt; G=$quota.antigravity; TP=$quota.antigravity.thirdParty }
  $maxUsed = 0.0
  foreach ($id in $script:visiblePools) {
    $pool = $groups[$id]
    $plan = if ($pool.shortPlanName) { $pool.shortPlanName } else { $pool.planName }
    if ($id -eq 'TP') { $plan = 'Antigravity · 第三方' }
    if ($id -eq 'G') { $plan = 'Antigravity' }
    if ($null -ne $pool.thirtyDay.roiPercentage) {
      $plan += "  ·  ROI $([int]$pool.thirtyDay.roiPercentage)%"
    }
    $source = if ($id -eq 'TP') { $quota.antigravity } else { $pool }
    $expired = $source.syncDiagnostic.status -eq 'auth_expired'
    if ($expired) { $plan = "登录过期 · $plan" }
    $ctrlHud["Plan$id"].Text = $plan
    foreach ($view in 'Mini','Tb') {
      $ctrlBall["${view}Label$id"].Text = if ($expired) { "$($poolNames[$id])*" } else { $poolNames[$id] }
    }
    $weekly = $null -ne $pool.fiveHour.supported -and -not $pool.fiveHour.supported
    foreach ($period in '5H','7D') {
      $key = "$id$period"
      $property = if ($period -eq '5H') { 'fiveHour' } else { 'sevenDay' }
      $window = $pool.$property
      $budget = $pool.("${property}BudgetUsd")
      $unlimited = $weekly -and $period -eq '5H'
      $available = -not $unlimited -and ($null -ne $window.remainingPercentage -or $null -ne $window.nativeRemainingPct -or $null -ne $window.usedPercentage)
      $color = "Accent$id"
      $fill = 0.0
      $pctText = '—'
      $ctrlHud["Title$key"].Text = $period
      $ctrlHud["Box$key"].ToolTip = '右键同步重置时间'
      if ($period -eq '7D') { Set-SevenDayResetMeta $key $period $window }
      $ctrlHud["Reset$key"].Tag = $null
      $ctrlHud["Reset$key"].Text = ''
      $ctrlHud["Meta$key"].Text = ''
      if ($window) {
        $meta = '{0}轮 · ${1:N1}' -f $window.turns, $window.costUsd
        if ($budget -gt 0) { $meta += ('/${0:N0}' -f $budget) }
        $ctrlHud["Meta$key"].Text = $meta
        $ctrlHud["Meta$key"].ToolTip = $meta
      }
      if ($unlimited) {
        $pctText = $UI.no5hLimit
        $ctrlHud["Reset$key"].Text = $UI.weeklyOnlyTag
      } elseif ($available) {
        $rem = if ($null -ne $window.nativeRemainingPct) { [double]$window.nativeRemainingPct }
               elseif ($null -ne $window.remainingPercentage) { [double]$window.remainingPercentage }
               else { 100.0 - [double]$window.usedPercentage }
        $rem = [Math]::Max(0.0, [Math]::Min(100.0, $rem))
        $used = 100.0 - $rem
        $maxUsed = [Math]::Max($maxUsed, $used)
        if ($used -ge 85) { $color = 'Error' } elseif ($used -ge 65) { $color = 'Warning' }
        $fill = if ($state.showRemaining) { $rem } else { $used }
        $prefix = if ($state.showRemaining) { $UI.remPrefix } else { $UI.usedPrefix }
        $digits = if ($key -eq 'O7D') { 'F1' } else { 'F0' }
        $pctText = "$prefix$($fill.ToString($digits))%"
        $ctrlHud["Reset$key"].Tag = $window
      }
      $brush = $ballWin.Resources[$color]
      $ctrlHud["Pct$key"].Text = $pctText
      $ctrlHud["Pct$key"].Foreground = $brush
      $ctrlHud["Fill$key"].Background = $brush
      $ctrlHud["Fill$key"].Width = 176 * $fill / 100
      if (($period -eq '7D') -eq $weekly) {
        foreach ($view in 'Mini','Tb') {
          $hint = if ($expired) { ' · 登录过期，配额可能过时' } else { '' }
          $ctrlBall["${view}Item$id"].ToolTip = "$($poolNames[$id]) · $period  $pctText$hint"
          $ctrlBall["${view}Fill$id"].Background = $brush
          $ctrlBall["${view}Fill$id"].Width = 82 * $fill / 100
          $ctrlBall["${view}Text$id"].Text = if ($available) { "$($fill.ToString($digits))%" } else { '—' }
        }
      }
    }
  }
  $script:quotaSignal = if ($maxUsed -ge 85) { 'Error' } elseif ($maxUsed -ge 65) { 'Warning' } else { 'AccentO' }
  $script:lastSnapshot = $snap
  Update-Countdowns
  Update-SyncStatus
}


# Async HTTP Client & Auto-Start Server Logic
$httpClient = New-Object System.Net.Http.HttpClient
$httpClient.Timeout = [TimeSpan]::FromSeconds(20)
$monitorUrl = "http://127.0.0.1:$Port/api/monitor?days=today"
$snapshotUrl = "http://127.0.0.1:$Port/api/snapshot?days=today"
$script:apiUrl = $monitorUrl
$script:lastCountdown = [DateTime]::MinValue
$webUrl = "http://127.0.0.1:$Port"

$script:pendingTask = $null
$script:pendingResetTask = $null
$script:lastFetchTime = [DateTime]::MinValue
$script:lastServerStartAttempt = [DateTime]::MinValue
$script:consecutiveFailures = 0
$script:nextPollDelaySec = 15.0

function Invoke-QuotaResetAction([string]$poolKey, [string]$actionOrMode = 'sync') {
  if ($null -ne $script:pendingResetTask -and -not $script:pendingResetTask.IsCompleted) { return }
  $ctrlHud.SyncText.Text = $UI.syncing
  $endpoint = "http://127.0.0.1:$Port/api/quota-sync"
  $bodyObj = @{ pool = $poolKey }
  $jsonBody = $bodyObj | ConvertTo-Json -Compress
  $content = New-Object System.Net.Http.StringContent($jsonBody, [System.Text.Encoding]::UTF8, "application/json")
  $script:pendingResetTask = $httpClient.PostAsync($endpoint, $content)
}

function Start-BackendServerIfNeeded {
  param([switch]$ForceCheck)
  $sinceLast = ([DateTime]::Now - $script:lastServerStartAttempt).TotalSeconds
  if (-not $ForceCheck -and $sinceLast -lt 20.0) { return }
  $script:lastServerStartAttempt = [DateTime]::Now
  if (Test-BackendHealth $Port 300) { return }
  if (Test-Path $serverScript) {
    try {
      Start-Process -FilePath $script:nodeExe -ArgumentList "`"$serverScript`"" -WorkingDirectory $rootDir -WindowStyle Hidden | Out-Null
    } catch {}
  }
}

function Request-SnapshotNow {
  if ($null -ne $script:pendingTask) {
    return
  }
  if (-not $script:lastSnapshot) { Update-SyncStatus }
  $script:lastFetchTime = [DateTime]::Now
  $script:pendingTask = $httpClient.GetAsync($script:apiUrl)
}

# Dragging & Click vs Hover Logic on Ball / Taskbar Window (Pure WPF DIPs)
$script:isDragging = $false
$script:dragStartLocal = New-Object System.Windows.Point(0, 0)
$script:dragStartDip = New-Object System.Windows.Point(0, 0)
$script:didMoveDuringDrag = $false
$script:hoverStartMs = 0
$script:leaveStartMs = 0

function Set-DragDock([string]$mode, [double]$x, [double]$y) {
  $state.dockMode = $mode
  Apply-DockMode
  $script:dragStartLocal = [Windows.Point]::new($ballWin.Width / 2, $ballWin.Height / 2)
  if ($mode -eq 'float') {
    $state.left = [Math]::Max(0.0, $x - $script:dragStartLocal.X)
    $state.top = [Math]::Max(0.0, $y - $script:dragStartLocal.Y)
  } else {
    $state.taskbarLeft = [Math]::Max(0.0, $x - $script:dragStartLocal.X)
  }
  Apply-DockMode
  Update-ContextMenuLabels
}

$ctrlBall.BallRoot.Add_LostMouseCapture({ $script:isDragging = $false })
$hudWin.Add_SizeChanged({ if ($hudWin.IsVisible) { Update-HudPosition } })

$ctrlBall.BallRoot.Add_MouseLeftButtonDown({
  param($sender, $e)
  $script:isDragging = $true
  $script:didMoveDuringDrag = $false
  $pos = $e.GetPosition($ballWin)
  $script:dragStartLocal = $pos
  $script:dragStartDip = New-Object System.Windows.Point(($ballWin.Left + $pos.X), ($ballWin.Top + $pos.Y))
  $ctrlBall.BallRoot.CaptureMouse() | Out-Null
})

$ctrlBall.BallRoot.Add_MouseMove({
  param($sender, $e)
  if (-not $script:isDragging) { return }
  $pos = $e.GetPosition($ballWin)
  $currDipX = $ballWin.Left + $pos.X
  $currDipY = $ballWin.Top + $pos.Y
  $dx = $currDipX - $script:dragStartDip.X
  $dy = $currDipY - $script:dragStartDip.Y

  if ([Math]::Abs($dx) -gt 4 -or [Math]::Abs($dy) -gt 4) {
    $script:didMoveDuringDrag = $true
  }
  if (-not $script:didMoveDuringDrag) { return }

  $wa = [System.Windows.SystemParameters]::WorkArea
  $screenW = [System.Windows.SystemParameters]::PrimaryScreenWidth

  if ($state.dockMode -eq 'taskbar') {
    # If pulled well above the taskbar (>38px above WorkArea.Bottom), auto-undock to Floating Ball mode
    if ($currDipY -lt ($wa.Bottom - 38)) {
      Set-DragDock 'float' $currDipX $currDipY
      return
    }

    # Otherwise slide smoothly left/right along the taskbar
    $newLeft = $currDipX - $script:dragStartLocal.X
    $newLeft = [Math]::Max(4, [Math]::Min($newLeft, $screenW - $ballWin.Width - 4))
    $ballWin.Left = $newLeft
    $ballWin.Top = Get-TaskbarTop
    $state.taskbarLeft = $newLeft
    if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible) {
      Update-HudPosition
    }
  } else {
    # In Float mode: if dragged down into the bottom taskbar strip, auto-dock into Taskbar Bar mode
    if ($currDipY -ge ($wa.Bottom - 10)) {
      Set-DragDock 'taskbar' $currDipX $currDipY
      return
    }

    $newLeft = $currDipX - $script:dragStartLocal.X
    $newTop = $currDipY - $script:dragStartLocal.Y

    # Soft snap to screen edges within 14px
    if ([Math]::Abs($newLeft - $wa.Left) -lt 14) { $newLeft = $wa.Left + 4 }
    if ([Math]::Abs(($newLeft + $ballWin.Width) - $wa.Right) -lt 14) { $newLeft = $wa.Right - $ballWin.Width - 4 }
    if ([Math]::Abs($newTop - $wa.Top) -lt 14) { $newTop = $wa.Top + 4 }
    if ([Math]::Abs(($newTop + $ballWin.Height) - $wa.Bottom) -lt 14) { $newTop = $wa.Bottom - $ballWin.Height - 4 }

    $newLeft = [Math]::Max($wa.Left + 4, [Math]::Min($newLeft, $wa.Right - $ballWin.Width - 4))
    $newTop = [Math]::Max($wa.Top + 4, [Math]::Min($newTop, $wa.Bottom - $ballWin.Height - 4))
    $ballWin.Left = $newLeft
    $ballWin.Top = $newTop
    $state.left = $newLeft
    $state.top = $newTop
    if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible) {
      Update-HudPosition
    }
  }
})

$ctrlBall.BallRoot.Add_MouseLeftButtonUp({
  param($sender, $e)
  if ($script:isDragging) {
    $script:isDragging = $false
    $ctrlBall.BallRoot.ReleaseMouseCapture()
    if ($script:didMoveDuringDrag) {
      if ($state.dockMode -eq 'taskbar') {
        $state.taskbarLeft = $ballWin.Left
      } else {
        $state.left = $ballWin.Left
        $state.top = $ballWin.Top
      }
      Save-WidgetState
    } else {
      # Single click toggles Pinned Expanded HUD
      if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible -and $state.pinned) {
        $state.pinned = $false
        Update-ButtonsState
        Save-WidgetState
        Hide-HudPanel
      } else {
        $state.pinned = $true
        Update-ButtonsState
        Save-WidgetState
        Show-HudPanel
      }
    }
  }
})

# Allow dragging the HUD header bar too
$ctrlHud.HudHeaderBar.Add_MouseLeftButtonDown({
  param($sender, $e)
  if ($e.ClickCount -eq 1) {
    $oldLeft = $hudWin.Left
    $oldTop = $hudWin.Top
    $hudWin.DragMove()
    $dx = $hudWin.Left - $oldLeft
    $dy = $hudWin.Top - $oldTop
    if ($state.dockMode -eq 'taskbar') {
      $screenW = [System.Windows.SystemParameters]::PrimaryScreenWidth
      $ballWin.Left = [Math]::Max(4, [Math]::Min($ballWin.Left + $dx, $screenW - $ballWin.Width - 4))
      $ballWin.Top = Get-TaskbarTop
      $state.taskbarLeft = $ballWin.Left
    } else {
      $ballWin.Left = [Math]::Max(8, $ballWin.Left + $dx)
      $ballWin.Top = [Math]::Max(8, $ballWin.Top + $dy)
      $state.left = $ballWin.Left
      $state.top = $ballWin.Top
    }
    Apply-DockMode
    Save-WidgetState
  }
})

function Toggle-DockMode {
  if ($state.dockMode -eq 'taskbar') {
    $state.dockMode = 'float'
  } else {
    $state.dockMode = 'taskbar'
  }
  Apply-DockMode
  Update-ContextMenuLabels
  Save-WidgetState
}

# HUD Toolbar Button Handlers
$ctrlHud.BtnDockToggle.Add_Click({
  Toggle-DockMode
})

$ctrlHud.BtnCloseHud.Add_Click({
  $state.pinned = $false
  Update-ButtonsState
  Save-WidgetState
  Hide-HudPanel
})

$ctrlHud.BtnModeToggle.Add_Click({
  $state.showRemaining = -not $state.showRemaining
  Update-ButtonsState
  Save-WidgetState
  Render-Snapshot $script:lastSnapshot
})

$ctrlHud.BtnPinToggle.Add_Click({
  $state.pinned = -not $state.pinned
  Update-ButtonsState
  Save-WidgetState
})

$ctrlHud.BtnThemeToggle.Add_Click({
  $state.theme = if ($state.theme -eq 'dark') { 'light' } else { 'dark' }
  Apply-Theme
  Save-WidgetState
  Render-Snapshot $script:lastSnapshot
})

$ctrlHud.BtnRefreshNow.Add_Click({
  Request-SnapshotNow
})

$ctrlHud.BtnOpenWeb.Add_Click({
  if (-not (Test-BackendHealth $Port 800)) {
    Start-BackendServerIfNeeded -ForceCheck
    Start-Sleep -Milliseconds 600
  }
  Start-Process $webUrl | Out-Null
})

$ctrlHud.BtnOpacity.Add_Click({
  $state.opacityIndex = ($state.opacityIndex + 1) % $opacityLevels.Count
  Update-ButtonsState
  Save-WidgetState
})

# Create System Tray Icon (NotifyIcon) using Voxel Orb Icon
$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$customIcoPath = Join-Path (Join-Path $rootDir 'public') 'voxel-orb.ico'
if (Test-Path $customIcoPath) {
  $notifyIcon.Icon = New-Object System.Drawing.Icon($customIcoPath)
  try {
    $icoUri = New-Object System.Uri($customIcoPath, [System.UriKind]::Absolute)
    $ballWin.Icon = [System.Windows.Media.Imaging.BitmapFrame]::Create($icoUri)
    $hudWin.Icon = [System.Windows.Media.Imaging.BitmapFrame]::Create($icoUri)
  } catch {}
} else {
  $bmp = New-Object System.Drawing.Bitmap(16, 16)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))), 1, 1, 14, 14)
  $g.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 255, 133, 94))), 2, 2, 5, 12)
  $g.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 79, 156, 249))), 9, 2, 5, 12)
  $g.Dispose()
  $notifyIcon.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}
$notifyIcon.Text = $UI.trayTooltip
$notifyIcon.Visible = $true

$contextMenu = New-Object System.Windows.Forms.ContextMenuStrip
$miDockToggle = $contextMenu.Items.Add($UI.trayDockFloat)
$miToggleHud = $contextMenu.Items.Add($UI.trayToggleHud)
$miOpenWeb = $contextMenu.Items.Add($UI.trayOpenWeb)
$miRefresh = $contextMenu.Items.Add($UI.trayRefresh)
$miTheme = $contextMenu.Items.Add($UI.trayTheme)

$miSyncOfficial = New-Object System.Windows.Forms.ToolStripMenuItem("立即同步官方重置时间 (5H & 7D)")
$miSyncOfficial.Add_Click({ Invoke-QuotaResetAction 'all' 'sync' })
$contextMenu.Items.Add($miSyncOfficial) | Out-Null

# Right-click on individual 5H / 7D meter boxes triggers instant official quota & reset time sync
foreach ($boxPair in @(
  @{ ctrl = $ctrlHud.BoxC5H; pool = 'claude'; label = 'Claude 5H/7D' },
  @{ ctrl = $ctrlHud.BoxC7D; pool = 'claude'; label = 'Claude 5H/7D' },
  @{ ctrl = $ctrlHud.BoxO5H; pool = 'gpt'; label = 'GPT 5H/7D' },
  @{ ctrl = $ctrlHud.BoxO7D; pool = 'gpt'; label = 'GPT 5H/7D' },
  @{ ctrl = $ctrlHud.BoxG5H; pool = 'agy-gemini'; label = 'AGY Gemini 5H/7D' },
  @{ ctrl = $ctrlHud.BoxG7D; pool = 'agy-gemini'; label = 'AGY Gemini 5H/7D' },
  @{ ctrl = $ctrlHud.BoxTP5H; pool = 'agy-tp'; label = 'AGY 第三方 5H/7D' },
  @{ ctrl = $ctrlHud.BoxTP7D; pool = 'agy-tp'; label = 'AGY 第三方 5H/7D' }
)) {
  if ($null -eq $boxPair.ctrl) { continue }
  $boxMenu = New-Object System.Windows.Forms.ContextMenuStrip
  $poolVal = $boxPair.pool

  $hdr = New-Object System.Windows.Forms.ToolStripMenuItem("$($boxPair.label) · 官方自动同步")
  $hdr.Enabled = $false
  $boxMenu.Items.Add($hdr) | Out-Null
  $boxMenu.Items.Add("-") | Out-Null

  $bSyncPool = New-Object System.Windows.Forms.ToolStripMenuItem("立即同步该池官方 5H & 7D 重置时间")
  $bSyncPool.Tag = $poolVal
  $bSyncPool.Add_Click({ param($s, $e) Invoke-QuotaResetAction ([string]$s.Tag) 'sync' })
  $boxMenu.Items.Add($bSyncPool) | Out-Null

  $bSyncAll = New-Object System.Windows.Forms.ToolStripMenuItem("强制同步全平台官方重置时间")
  $bSyncAll.Add_Click({ Invoke-QuotaResetAction 'all' 'sync' })
  $boxMenu.Items.Add($bSyncAll) | Out-Null

  $boxPair.ctrl.Tag = $boxMenu
  $boxPair.ctrl.Add_MouseRightButtonUp({
    param($s, $e)
    $pos = [System.Windows.Forms.Control]::MousePosition
    $s.Tag.Show($pos.X, $pos.Y)
    $e.Handled = $true
  })
}

$contextMenu.Items.Add("-") | Out-Null
$miExit = $contextMenu.Items.Add($UI.trayExit)

function Update-ContextMenuLabels {
  if ($state.dockMode -eq 'taskbar') {
    $miDockToggle.Text = $UI.trayDockFloat
  } else {
    $miDockToggle.Text = $UI.trayDockTaskbar
  }
}

$miDockToggle.Add_Click({
  Toggle-DockMode
})

$miToggleHud.Add_Click({
  if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible) {
    $state.pinned = $false
    Update-ButtonsState
    Hide-HudPanel
  } else {
    $state.pinned = $true
    Update-ButtonsState
    Show-HudPanel
  }
})

$miOpenWeb.Add_Click({
  if (-not (Test-BackendHealth $Port 800)) {
    Start-BackendServerIfNeeded -ForceCheck
    Start-Sleep -Milliseconds 600
  }
  Start-Process $webUrl | Out-Null
})
$miRefresh.Add_Click({ Request-SnapshotNow })
$miTheme.Add_Click({
  $state.theme = if ($state.theme -eq 'dark') { 'light' } else { 'dark' }
  Apply-Theme
  Save-WidgetState
  Render-Snapshot $script:lastSnapshot
})

function Stop-FloatingBall {
  $timer.Stop()
  $notifyIcon.Visible = $false
  $notifyIcon.Dispose()
  try { $hudWin.Close() } catch {}
  try { $ballWin.Close() } catch {}
  try { $httpClient.Dispose() } catch {}
  try { $mutex.ReleaseMutex() } catch {}
  [System.Windows.Threading.Dispatcher]::ExitAllFrames()
  [Environment]::Exit(0)
}

$miExit.Add_Click({ Stop-FloatingBall })
$ctrlHud.BtnExitApp.Add_Click({ Stop-FloatingBall })
$ballWin.ContextMenu = $null
$ctrlBall.BallRoot.Add_MouseRightButtonUp({
  Update-ContextMenuLabels
  $pos = [System.Windows.Forms.Control]::MousePosition
  $contextMenu.Show($pos.X, $pos.Y)
})

$notifyIcon.ContextMenuStrip = $contextMenu
$notifyIcon.Add_MouseClick({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible) {
      $state.pinned = $false
      Update-ButtonsState
      Hide-HudPanel
    } else {
      $state.pinned = $true
      Update-ButtonsState
      Show-HudPanel
    }
  }
})

$script:ballHwnd = [IntPtr]::Zero
$script:hudHwnd = [IntPtr]::Zero

$ballWin.Add_SourceInitialized({
  $script:ballHwnd = (New-Object System.Windows.Interop.WindowInteropHelper($ballWin)).Handle
  [Win32WindowHelper]::MakeToolWindow($script:ballHwnd)
  [Win32WindowHelper]::KeepOnTop($script:ballHwnd)
})

$hudWin.Add_SourceInitialized({
  $script:hudHwnd = (New-Object System.Windows.Interop.WindowInteropHelper($hudWin)).Handle
  [Win32WindowHelper]::MakeToolWindow($script:hudHwnd)
  [Win32WindowHelper]::KeepOnTop($script:hudHwnd)
})

# Main UI Tick Timer (150ms interval for smooth hover detection + z-order above taskbar + async HTTP check + 15s polling)
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(150)
$script:lastZOrderCheck = [DateTime]::MinValue

$timer.Add_Tick({
  # 0. Keep Taskbar Bar / Floating Ball above Windows 11 Taskbar (Shell_TrayWnd) without stealing focus
  if ($state.dockMode -eq 'taskbar' -and ([DateTime]::Now - $script:lastZOrderCheck).TotalSeconds -ge 1) {
    $script:lastZOrderCheck = [DateTime]::Now
    [Win32WindowHelper]::KeepOnTop($script:ballHwnd)
    if ($hudWin.IsVisible) { [Win32WindowHelper]::KeepOnTop($script:hudHwnd) }
  }

  # 1. Check single-instance wake signal
  if ($wakeEvent.WaitOne(0)) {
    $ballWin.Show()
    $state.pinned = $true
    Update-ButtonsState
    Show-HudPanel
    Request-SnapshotNow
  }

  # 2. Check Hover Expand / Auto Collapse
  if (-not $script:isDragging) {
    $overBall = $ballWin.IsMouseOver
    $overHud = ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible) -and $hudWin.IsMouseOver

    if ($overBall -or $overHud) {
      $script:leaveStartMs = 0
      if ($hudWin.Visibility -ne [System.Windows.Visibility]::Visible) {
        if ($script:hoverStartMs -eq 0) {
          $script:hoverStartMs = [Environment]::TickCount
        } elseif (([Environment]::TickCount - $script:hoverStartMs) -ge 200) {
          Show-HudPanel
        }
      }
    } else {
      $script:hoverStartMs = 0
      if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible -and -not $state.pinned) {
        if ($script:leaveStartMs -eq 0) {
          $script:leaveStartMs = [Environment]::TickCount
        } elseif (([Environment]::TickCount - $script:leaveStartMs) -ge 380) {
          Hide-HudPanel
        }
      }
    }
  }

  # 3. Check pending async HTTP task
  if ($null -ne $script:pendingResetTask -and $script:pendingResetTask.IsCompleted) {
    $rt = $script:pendingResetTask
    $script:pendingResetTask = $null
    if ($rt.Status -eq [System.Threading.Tasks.TaskStatus]::RanToCompletion -and $rt.Result.IsSuccessStatusCode) {
      Request-SnapshotNow
    } else {
      $ctrlHud.SyncText.Text = '配额同步失败'
      $ctrlHud.SyncText.Foreground = $hudWin.Resources['Error']
    }
    if ($rt.Status -eq [System.Threading.Tasks.TaskStatus]::RanToCompletion) { $rt.Result.Dispose() }
  }

  if ($null -ne $script:pendingTask -and $script:pendingTask.IsCompleted) {
    $task = $script:pendingTask
    $script:pendingTask = $null
    $response = $null
    try {
      $response = $task.GetAwaiter().GetResult()
      if ($script:apiUrl -eq $monitorUrl -and ([int]$response.StatusCode -in 404,405 -or $response.Content.Headers.ContentType.MediaType -eq 'text/html')) {
        $script:apiUrl = $snapshotUrl
        Request-SnapshotNow
      } else {
        $response.EnsureSuccessStatusCode() | Out-Null
        $snapObj = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
        if ($null -eq $snapObj.todayStats.combined) { throw 'Missing todayStats' }
        $stamp = if ($snapObj.generatedAt) { [DateTimeOffset]::Parse($snapObj.generatedAt).ToLocalTime() } else { [DateTimeOffset]::Now }
        Render-Snapshot $snapObj
        $script:lastSync = $stamp.ToString('HH:mm:ss')
        $script:syncState = 'online'
        Update-SyncStatus
        $script:consecutiveFailures = 0
        $script:nextPollDelaySec = 15.0
      }
    } catch {
      $script:consecutiveFailures++
      $script:syncState = if ($response) { 'invalid' } else { 'offline' }
      Update-SyncStatus
      $script:lastFetchTime = [DateTime]::Now
      $script:nextPollDelaySec = [Math]::Min(30.0, 3 * [Math]::Pow(2, [Math]::Min(4, $script:consecutiveFailures - 1)))
      $script:apiUrl = $monitorUrl
      if (-not $response) { Start-BackendServerIfNeeded }
    } finally {
      if ($response) { $response.Dispose() }
    }
  }

  # Update time labels locally, without re-fetching usage or repainting all meters.
  if ($hudWin.IsVisible -and ([DateTime]::Now - $script:lastCountdown).TotalSeconds -ge 5) {
    Update-Countdowns
    $script:lastCountdown = [DateTime]::Now
  }


  # 4. Poll normally every 15s and retry after 3-30s on failure.
  $elapsedSec = ([DateTime]::Now - $script:lastFetchTime).TotalSeconds
  if ($null -eq $script:pendingTask -and $elapsedSec -ge $script:nextPollDelaySec) {
    Request-SnapshotNow
  }
})

# Initialize UI state & start
Apply-Theme
Apply-DockMode
Update-ContextMenuLabels
if (-not (Test-Path $stateFile)) { Save-WidgetState }
$ballWin.Show()

if ($state.pinned) {
  Show-HudPanel
}
Request-SnapshotNow
$timer.Start()

[System.Windows.Threading.Dispatcher]::Run()

} catch {
  $errMsg = $_.Exception.ToString()
  $logPath = Join-Path $rootDir "data\floating-ball-error.log"
  try {
    if (-not (Test-Path (Join-Path $rootDir "data"))) {
      New-Item -ItemType Directory -Path (Join-Path $rootDir "data") -Force | Out-Null
    }
    Set-Content -Path $logPath -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $errMsg" -Encoding UTF8
  } catch {}
  [System.Windows.Forms.MessageBox]::Show("悬浮球启动异常：`n`n$errMsg`n`n错误日志已写入: $logPath", "AI Usage Dashboard 错误", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
  exit 1
}
