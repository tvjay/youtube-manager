// Shared by every overlay page: listens to the server's event stream and reconnects by itself.
//   listen(url, { eventName: data => … }, down => …)   down(true) when the server can't be reached, down(false) when it is back
// A page that stays open (a keyer's browser source) reloads itself when the server was restarted, e.g. after an update.
//   setupNote(label) gives a down() that shows (and removes) the red "server unreachable" note
'use strict';
let serverBuild = null;
function listen(url, handlers, down) {
  const connect = () => {
    const es = new EventSource(url);
    es.addEventListener('hello', e => {
      const b = JSON.parse(e.data).build;
      if (serverBuild && b !== serverBuild) location.reload(); else serverBuild = b;
    });
    for (const [name, fn] of Object.entries(handlers)) es.addEventListener(name, e => fn(JSON.parse(e.data)));
    es.onerror = () => {
      // an error answer closes the stream for good: say so and try again
      if (es.readyState === EventSource.CLOSED) { down(true); setTimeout(connect, 5000); }
    };
    es.onopen = () => down(false);
  };
  connect();
}
function setupNote(label) {
  return isDown => {
    const n = document.querySelector('.setup');
    if (!isDown) { n?.remove(); return; }
    if (!n) document.body.append(Object.assign(document.createElement('div'), { className: 'setup', textContent: label + ': server unreachable — retrying' }));
  };
}
