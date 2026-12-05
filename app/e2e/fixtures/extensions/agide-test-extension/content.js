// The content script marks every page it runs in. It fills the password field and shows the extension's frame when
// the popup asks, with a value that the popup derives at run time.
document.documentElement.setAttribute('data-agide-test-extension', 'content-script');

function setValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function showFrame() {
  if (document.getElementById('agide-test-frame')) return;
  const frame = document.createElement('iframe');
  frame.id = 'agide-test-frame';
  frame.src = chrome.runtime.getURL('frame.html');
  frame.style.cssText = 'position:fixed;right:8px;bottom:8px;width:240px;height:96px;border:1px solid gray;z-index:2147483647;';
  document.body.append(frame);
}

function hideFrame() {
  document.getElementById('agide-test-frame')?.remove();
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.type === 'agide-test-fill' && typeof message.value === 'string') {
    const fields = document.querySelectorAll('input[type="password"]');
    fields.forEach((field) => setValue(field, message.value));
    respond({ filled: fields.length });
  } else if (message?.type === 'agide-test-show-frame') {
    showFrame();
    respond({ shown: true });
  } else if (message?.type === 'agide-test-hide-frame') {
    hideFrame();
    respond({ shown: false });
  }
  return false;
});
