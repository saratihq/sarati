/** Calls `then` each time the person is back at this tab; a phone's browser tells it by the page being shown again, not by its focus. Answers how to stop. */
export function onComeBack(then: () => void): () => void {
  const back = () => then();
  const shown = () => {
    if (document.visibilityState === "visible") then();
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", shown);
  return () => {
    window.removeEventListener("focus", back);
    document.removeEventListener("visibilitychange", shown);
  };
}
