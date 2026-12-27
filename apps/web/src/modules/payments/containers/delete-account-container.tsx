import { useT } from "@/common/hooks/use-locale";
import { paymentsMessages } from "@/config/messages/payments";
import { DeleteAccountPage } from "../components/delete-account-page";

export function DeleteAccountContainer() {
  const copy = paymentsMessages(useT()).deletion;
  return <DeleteAccountPage copy={copy} />;
}
