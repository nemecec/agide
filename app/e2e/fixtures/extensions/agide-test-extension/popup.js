// The value that the popup fills is the start of a hash of a fixed phrase, derived here at run time.
async function fillValue() {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('agide test extension fill value'));
  return Array.from(new Uint8Array(digest).slice(0, 12), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function send(message) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) return { error: 'no active tab' };
  return chrome.tabs.sendMessage(tab.id, message);
}

const status = document.getElementById('status');
document.getElementById('fill').addEventListener('click', async () => {
  const answer = await send({ type: 'agide-test-fill', value: await fillValue() });
  status.textContent = answer?.filled === undefined ? 'No page answered' : 'Filled';
});
document.getElementById('show-frame').addEventListener('click', async () => {
  await send({ type: 'agide-test-show-frame' });
  status.textContent = 'Frame shown';
});
document.getElementById('hide-frame').addEventListener('click', async () => {
  await send({ type: 'agide-test-hide-frame' });
  status.textContent = 'Frame hidden';
});
