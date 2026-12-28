let draft: string | undefined;

export const askDraft = {
  get: () => draft,
  set(value: string) {
    draft = value;
  },
};

export function clearAskDraft() {
  draft = undefined;
}
