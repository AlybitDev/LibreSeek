const $ = (id) => document.getElementById(id);
let running = false;
let problem = '';

function show(state) {
  running = state.running;
  $('toggle').textContent = running ? 'Stop' : 'Start';
  $('port').disabled = running;
  if (document.activeElement !== $('port')) $('port').value = state.port;
  $('message').textContent = problem || (running ? `Running. ${state.connected} connected, ${state.authors} sharing.` : 'Stopped.');
  $('addresses').replaceChildren(...state.addresses.map((address) => {
    const li = document.createElement('li');
    li.textContent = address;
    return li;
  }));
}

$('toggle').onclick = async () => {
  problem = '';
  try {
    show(await (running ? window.server.stop() : window.server.start(Number($('port').value))));
  } catch (error) {
    problem = error.message.replace(/^Error invoking remote method '\w+': (\w*Error: )?/, '');
  }
};

window.server.state().then(show);
setInterval(async () => show(await window.server.state()), 2000);
