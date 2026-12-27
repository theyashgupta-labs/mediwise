import { ProfileSwitcher } from "../components/profile-switcher";
import { useActiveProfile } from "../hooks/use-active-profile";
import { useSwitchProfile } from "../hooks/use-switch-profile";

export function ProfileSwitcherContainer() {
  const { profile, profiles, profileError } = useActiveProfile();
  const switchProfile = useSwitchProfile();
  return (
    <ProfileSwitcher
      profiles={profiles}
      active={profile}
      unavailable={!!profileError}
      onSelect={switchProfile}
    />
  );
}
