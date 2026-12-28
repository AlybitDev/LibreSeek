const $ = (id) => document.getElementById(id);
const api = window.libreseek;
let sharing = false;

const say = (text) => ($('message').textContent = text);
const servers = () => $('servers').value.split(/[\s,]+/).filter(Boolean);
// Errors arrive wrapped in Electron's own wording.
const reason = (error) => error.message.replace(/^Error invoking remote method '\w+': (\w*Error: )?/, '');

// Text from other people is only ever set with textContent.
function item(text, detail, button) {
  const li = document.createElement('li');
  const label = document.createElement('span');
  label.textContent = text;
  const small = document.createElement('small');
  small.textContent = detail ? `  ${detail}` : '';
  label.append(small);
  li.append(label, ...(button ? [button] : []));
  return li;
}

async function run(button, work) {
  button.disabled = true;
  try {
    await work();
  } catch (error) {
    say(reason(error));
  }
  button.disabled = false;
}

$('search').addEventListener('submit', (event) => {
  event.preventDefault();
  run($('search').querySelector('button'), async () => {
    say('Searching…');
    $('results').replaceChildren();
    const results = await api.search(servers(), $('query').value);
    say(results.length ? `${results.length} book(s) found.` : 'No books found.');
    $('results').replaceChildren(...results.map((book) => {
      const button = document.createElement('button');
      button.textContent = 'Download';
      button.onclick = () => run(button, async () => {
        say(`Downloading ${book.title}…`);
        say(`Saved to ${await api.download(book.id)}`);
      });
      return item(book.title, `by ${book.author} [${book.fingerprint}], ${Math.ceil(book.size / 1024)} KB`, button);
    }));
  });
});

for (const [button, kind, label] of [['shareFolder', 'share', 'sharePath'], ['downloadFolder', 'download', 'downloadPath']]) {
  $(button).onclick = () => run($(button), async () => {
    const folder = await api.chooseFolder(kind);
    if (folder) $(label).textContent = folder;
  });
}

// The pen name and folder are fixed while sharing, including while it starts.
const lock = (locked) => {
  for (const id of ['name', 'shareFolder']) $(id).disabled = locked;
};

$('share').onclick = () => run($('share'), async () => {
  if (sharing) {
    await api.stopSharing();
    $('status').replaceChildren();
    $('shared').replaceChildren();
    say('Stopped sharing.');
  } else {
    say('Reading your books…');
    lock(true);
    const { books, fingerprint } = await api.share(servers(), $('name').value.trim()).catch((error) => {
      lock(false);
      throw error;
    });
    $('shared').replaceChildren(...books.map((title) => item(title)));
    say(`Sharing ${books.length} book(s). Your key fingerprint is ${fingerprint}.`);
  }
  sharing = !sharing;
  $('share').textContent = sharing ? 'Stop sharing' : 'Start sharing';
  lock(sharing);
});

api.onStatus((status) => {
  $('status').replaceChildren(...status.map((s) => item(s.url, s.online ? 'connected' : 'offline, retrying')));
});
api.onLog(say);

api.settings().then((settings) => {
  $('servers').value = settings.servers.join('\n');
  $('name').value = settings.name;
  $('sharePath').textContent = settings.share || 'No folder chosen';
  $('downloadPath').textContent = settings.download;
});
