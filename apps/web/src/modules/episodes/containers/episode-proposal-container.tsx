import { EpisodeProposal } from "../components/episode-proposal";
import { useEpisodeMutations } from "../hooks/use-episodes";
import type { Proposal } from "../types";

type EpisodeProposalContainerProps = {
  profileId: string;
  proposal: Proposal;
};

export function EpisodeProposalContainer({ profileId, proposal }: EpisodeProposalContainerProps) {
  const { create, dismiss } = useEpisodeMutations();
  return (
    <EpisodeProposal
      key={proposal.reportIds.join()}
      proposal={proposal}
      busy={create.isPending || dismiss.isPending}
      failed={create.isError ? "save" : dismiss.isError ? "dismiss" : null}
      onSave={({ name, note }) => {
        dismiss.reset();
        create.mutate({ profileId, name, note, reportIds: proposal.reportIds });
      }}
      onDismiss={() => {
        create.reset();
        dismiss.mutate(profileId);
      }}
    />
  );
}
