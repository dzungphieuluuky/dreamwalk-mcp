(function () {
  const scriptEl = document.currentScript;
  const expectedToken = scriptEl?.dataset?.mcpDropToken || '';
  if (scriptEl?.dataset) {
    delete scriptEl.dataset.mcpDropToken;
  }

  if (!expectedToken) return;

  if (typeof window.__mcpDragListenerDispose === 'function') {
    window.__mcpDragListenerDispose();
  }

  const DATA_URL_RE = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i;

  const onMessage = event => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (
      !event.data ||
      event.data.type !== 'MCP_DROP_FILE' ||
      typeof event.data.token !== 'string' ||
      !expectedToken ||
      event.data.token !== expectedToken
    ) {
      return;
    }
    if (typeof event.data.fileData !== 'string' || typeof event.data.fileName !== 'string') return;

    const match = DATA_URL_RE.exec(event.data.fileData);
    if (!match) return;

    let file;
    try {
      const mime = match[1] || '';
      const isBase64 = Boolean(match[2]);
      const payload = match[3];
      let bytes;
      if (isBase64) {
        const binary = atob(payload);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(payload));
      }
      const fileType = typeof event.data.fileType === 'string' ? event.data.fileType : '';
      const lastModified = typeof event.data.lastModified === 'number' ? event.data.lastModified : undefined;
      const blob = new Blob([bytes], { type: mime });
      file = new File([blob], event.data.fileName, { type: fileType || mime, lastModified });
    } catch {
      return;
    }
    const randomText = null;
    // Target the drop zone with multiple fallback selectors
    const dropZone =
      document.querySelector('div[xapfileselectordropzone]') ||
      document.querySelector('.text-input-field') ||
      document.querySelector('.input-area') ||
      document.querySelector('.ql-editor');
    if (!dropZone) {
      console.error('Drop zone not found using any of the selectors');
      return;
    }
    console.log(`Found drop zone: ${dropZone.className}`);
    // Create a more complete DataTransfer-like object
    const dataTransfer = {
      files: [file],
      types: ['Files', 'application/x-moz-file'],
      items: [
        {
          kind: 'file',
          type: file.type,
          getAsFile: function () {
            return file;
          },
        },
      ],
      getData: function (format) {
        if (format && format.toLowerCase() === 'text/plain' && randomText) return randomText;
        return '';
      },
      setData: function () {},
      clearData: function () {},
      dropEffect: 'copy',
      effectAllowed: 'copyMove',
    };
    // Create more complete drag events sequence
    const dragEnterEvent = new Event('dragenter', { bubbles: true, cancelable: true });
    const dragOverEvent = new Event('dragover', { bubbles: true, cancelable: true });
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    // Attach dataTransfer to all events
    [dragEnterEvent, dragOverEvent, dropEvent].forEach(event => {
      Object.defineProperty(event, 'dataTransfer', {
        value: dataTransfer,
        writable: false,
      });
    });
    // Simulate preventDefault() calls that would happen in a real drag
    dragOverEvent.preventDefault = function () {
      console.log('dragover preventDefault called');
      Event.prototype.preventDefault.call(this);
    };
    dropEvent.preventDefault = function () {
      console.log('drop preventDefault called');
      Event.prototype.preventDefault.call(this);
    };
    // Complete drag simulation sequence
    console.log('Starting drag simulation sequence');
    console.log('1. Dispatching dragenter event');
    dropZone.dispatchEvent(dragEnterEvent);
    console.log('2. Dispatching dragover event');
    dropZone.dispatchEvent(dragOverEvent);
    console.log('3. Dispatching drop event');
    dropZone.dispatchEvent(dropEvent);
    console.log('Drag and drop simulation completed successfully');
    // Validate the operation worked by checking for file preview element
    // setTimeout(() => {
    //   const filePreview = document.querySelector('.file-preview');
    //   if (filePreview) {
    //     console.log('Success: File preview element found in DOM');
    //   } else {
    //     console.warn('Note: File preview element not found in DOM. The operation might still have worked.');
    //   }
    // }, 1000);
  };

  window.addEventListener('message', onMessage);
  window.__mcpDragListener = true;
  window.__mcpDragListenerDispose = () => {
    window.removeEventListener('message', onMessage);
    delete window.__mcpDragListener;
    delete window.__mcpDragListenerDispose;
  };
})();
