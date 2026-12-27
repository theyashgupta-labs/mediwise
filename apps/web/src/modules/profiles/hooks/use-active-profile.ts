import { useT } from "@/common/hooks/use-locale";
import { profilesMessages } from "@/config/messages/profiles";
import { setActiveProfileId, useProfileSelection } from "./use-profile-selection";
import { useProfiles } from "./use-profiles";

/**
 * Returns the profile every feature is scoped to, and a setter shared by every caller.
 *
 * @remarks
 * Falls back to the self profile when nothing is stored or the stored profile was removed.
 */
export function useActiveProfile() {
  const t = profilesMessages(useT());
  const profiles = useProfiles();
  const list = profiles.data ?? [];
  const profile = useProfileSelection(list);
  const profileError =
    !profile && !profiles.isPending
      ? { message: t.page.loadError, onRetry: () => profiles.refetch() }
      : undefined;
  return { profile, profiles: list, profileError, setActiveProfileId };
}
