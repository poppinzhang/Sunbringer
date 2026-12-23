(() => {
  const finish = () => {
    globalThis.__sunbringerPreviewComposition?.resolve();
    delete globalThis.__sunbringerPreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__sunbringerPreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
