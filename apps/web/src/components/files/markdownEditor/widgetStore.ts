/** An element inside the editor that React draws into. */
export interface EditorWidget<Content = unknown> {
  readonly id: number;
  readonly element: HTMLElement;
  readonly content: Content;
}

/**
 * Hands elements that ProseMirror made to React. One change of the document can add many of them,
 * so readers hear about it once, before the next paint.
 */
export function createWidgetStore<Content>() {
  const widgets = new Map<HTMLElement, EditorWidget<Content>>();
  const listeners = new Set<() => void>();
  let snapshot: readonly EditorWidget<Content>[] = [];
  let lastId = 0;
  let announcing = false;
  const announce = () => {
    if (announcing) return;
    announcing = true;
    queueMicrotask(() => {
      announcing = false;
      snapshot = [...widgets.values()];
      for (const listener of listeners) listener();
    });
  };
  return {
    set(element: HTMLElement, content: Content) {
      const id = widgets.get(element)?.id ?? ++lastId;
      widgets.set(element, { id, element, content });
      announce();
    },
    delete(element: HTMLElement) {
      if (widgets.delete(element)) announce();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
  };
}

export type WidgetStore<Content> = ReturnType<typeof createWidgetStore<Content>>;
