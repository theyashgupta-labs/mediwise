let draft: { profileId: string; value: string } | undefined;

export const askDraft = {
  get: () => draft,
  set(value: string, profileId: string | undefined) {
    draft = profileId ? { profileId, value } : undefined;
  },
};

export function clearAskDraft() {
  draft = undefined;
}
