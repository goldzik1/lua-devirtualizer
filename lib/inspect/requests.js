'use strict';
// The functions of the hosts whose result is the answer of a request, and the methods of `game` and HttpService that do the same.
const words = text => text.trim().split(/\s+/);

const REQUESTS = new Set(words(`request http_request syn.request http.request https.request socket.http.request ssl.https.request fluxus.request krnl.request PerformHttpRequestAwait
  WebSocket.connect WebSocket.new WebsocketClient.new websocket.connect websocket_connect syn.websocket.connect syn.WebSocket.new`));
const REQUEST_METHODS = new Set(words('HttpGet HttpGetAsync HttpPost HttpPostAsync GetAsync PostAsync RequestAsync'));

module.exports = { REQUESTS, REQUEST_METHODS };
