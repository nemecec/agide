// The worker answers the requests of the popup and the tests: it sets a badge at start, and it fetches an address
// on request so that a test can watch which hosts the session lets an extension reach.
chrome.action.setBadgeText({ text: '1' });

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.type !== 'agide-test-fetch' || typeof message.url !== 'string') return false;
  fetch(message.url)
    .then((response) => respond({ status: response.status }))
    .catch((error) => respond({ error: String(error?.message ?? error) }));
  return true;
});
