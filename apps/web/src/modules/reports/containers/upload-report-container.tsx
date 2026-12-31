import { useNavigate } from "@tanstack/react-router";
import { Camera, CircleAlert } from "lucide-react";
import { useRef, useState } from "react";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { ErrorState } from "@/common/components/error-state";
import { PageHeader } from "@/common/components/page-header";
import { ProblemError } from "@/common/utils/problem-error-class";
import { userRetry } from "@/common/utils/user-retry";
import { useSession } from "@/modules/auth";
import { ConsentGateContainer, useMe, useRefreshConsents } from "@/modules/me";
import { ProfileSwitcherContainer, useActiveProfile } from "@/modules/profiles";
import { DropZone } from "../components/drop-zone";
import { FilePreviewList } from "../components/file-preview-list";
import { SharedFilesPrompt } from "../components/shared-files-prompt";
import { UploadActions } from "../components/upload-actions";
import { sharedFilesLine } from "../config/shared-files-line";
import { usePhotoFlags } from "../hooks/use-photo-flags";
import { useSelectedFiles } from "../hooks/use-selected-files";
import { useSharedFiles } from "../hooks/use-shared-files";
import { useUploadReport } from "../hooks/use-upload-report";

export function UploadReportContainer() {
  const t = reportsMessages(useT());
  const navigate = useNavigate();
  const { profile, profileError } = useActiveProfile();
  const me = useMe();
  const session = useSession();
  const refreshConsents = useRefreshConsents();
  const selected = useSelectedFiles();
  const fileInput = useRef<HTMLInputElement>(null);
  const photoFlags = usePhotoFlags(selected.files);
  const shared = useSharedFiles(selected.add);
  const { upload, progress } = useUploadReport();
  const uploading = upload.isPending;
  const messages = [...selected.errors];
  if (shared.unreadable) messages.push(t.upload.errors.unreadable);
  if (upload.error) messages.push(upload.error.message);
  const [retryAfterConsent, setRetryAfterConsent] = useState(false);

  function submit() {
    if (!profile) return;
    userRetry.notify();
    upload.mutate(
      { profileId: profile.id, files: selected.files },
      {
        onSuccess: (id) => navigate({ to: "/reports/$reportId", params: { reportId: id } }),
        onError: (error) => {
          if (error instanceof ProblemError && error.status === 402)
            void navigate({ to: "/credits" });
          if (error instanceof ProblemError && error.status === 403) {
            setRetryAfterConsent(true);
            void refreshConsents();
          }
        },
      },
    );
  }

  const header = <PageHeader title={t.upload.title} description={t.upload.description} />;
  if (profileError) {
    return (
      <>
        {header}
        <ErrorState {...profileError} />
      </>
    );
  }
  return (
    <>
      {header}
      <div className="[&>[data-testid=consent-gate]]:max-w-2xl">
        <ConsentGateContainer
          signUpConsentVersion={
            session === undefined
              ? undefined
              : (session?.user.user_metadata.consent_version ?? null)
          }
          onGiven={() => {
            if (!retryAfterConsent) return;
            setRetryAfterConsent(false);
            submit();
          }}
        >
          <div className="grid max-w-2xl gap-4 lg:max-w-none lg:grid-cols-[minmax(0,40rem)_minmax(0,1fr)] lg:gap-x-10 lg:[&>*]:col-start-1">
            <SharedFilesPrompt
              files={shared.pending}
              uploading={uploading}
              onAdd={() => {
                upload.reset();
                shared.confirm();
              }}
              onRemove={shared.discard}
            />
            <DropZone
              ref={fileInput}
              disabled={uploading}
              onFiles={(files) => {
                upload.reset();
                if (files.length > 0) shared.dismiss();
                selected.add(files);
              }}
            />
            <p className="flex items-start gap-2 text-sm text-muted-foreground lg:col-start-2! lg:row-span-6 lg:row-start-1 lg:max-w-[32ch] lg:pt-2">
              <Camera className="mt-0.5 size-4 shrink-0" aria-hidden />
              {t.upload.tips.join(" ")}
            </p>
            {shared.count > 0 && selected.files.length > 0 && selected.errors.length === 0 && (
              <p role="status" className="text-sm">
                {sharedFilesLine(shared.count)}
              </p>
            )}
            {selected.files.length > 0 && (
              <FilePreviewList
                files={selected.files}
                progress={progress}
                photoFlags={photoFlags}
                uploading={uploading}
                onRemove={(index) => {
                  upload.reset();
                  selected.remove(index);
                }}
                onEmpty={() => fileInput.current?.focus()}
              />
            )}
            {messages.length > 0 && (
              <ul
                role="alert"
                data-card
                className="space-y-1 rounded-xl border bg-card p-4 text-sm text-destructive"
              >
                {messages.map((message) => (
                  <li key={message} className="flex items-start gap-2">
                    <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                    {message}
                  </li>
                ))}
              </ul>
            )}
            <UploadActions
              switcher={<ProfileSwitcherContainer />}
              credits={me.data?.credits}
              uploading={uploading}
              disabled={
                !profile ||
                shared.pending.length > 0 ||
                selected.files.length === 0 ||
                selected.errors.length > 0 ||
                uploading
              }
              onSubmit={submit}
            />
          </div>
        </ConsentGateContainer>
      </div>
    </>
  );
}
