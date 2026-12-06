// Must be imported first so nothing ever writes non-JSON-RPC text to stdout.
const toStderr = (...args) => console.error(...args);
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
