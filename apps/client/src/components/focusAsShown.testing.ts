/** What holds focus as `shown` first finds its element: read in the commit that puts it up, before that commit's passive effects run. */
export function focusAsShown(shown: () => Element | null): Promise<Element | null> {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!shown()) return;
      observer.disconnect();
      resolve(document.activeElement);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}
