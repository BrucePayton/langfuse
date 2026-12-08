import { useTranslation } from "@/src/features/i18n/useTranslation";
import {
  SplashScreen,
  type ValueProposition,
} from "@/src/components/ui/SplashScreen";
import {
  ClipboardCheck,
  Users,
  BarChart4,
  GitMerge,
  PlusIcon,
} from "@langfuse/icons";
import { type ComponentProps } from "react";
import { ActionButton } from "@/src/components/ActionButton";

export function AnnotationQueuesOnboarding({
  disabled,
  usageLimit,
  onClick,
}: {
  disabled: { reason: string } | undefined;
  usageLimit: ComponentProps<typeof ActionButton>["usageLimit"];
  onClick: () => void;
}) {
  const { tl } = useTranslation();
  const valuePropositions: ValueProposition[] = [
    {
      title: tl("Manage scoring workflows"),
      description: tl(
        "Create and manage annotation queues to streamline your scoring workflows",
      ),
      icon: ClipboardCheck,
    },
    {
      title: tl("Collaborate with annotators"),
      description: tl(
        "Invite team members to annotate and evaluate your LLM outputs",
      ),
      icon: Users,
    },
    {
      title: tl("Track annotation metrics"),
      description: tl(
        "Monitor annotation progress and quality metrics across your team",
      ),
      icon: BarChart4,
    },
    {
      title: tl("Baseline evaluation efforts"),
      description: tl(
        "Use annotation data as a baseline to evaluate your other evaluation metrics",
      ),
      icon: GitMerge,
    },
  ];

  return (
    <SplashScreen
      title={tl("Get Started with Annotation Queues")}
      description={tl(
        "Annotation queues help you manage manual annotation/labeling for your LLM projects. Create queues, define annotation metrics, and track progress.",
      )}
      valuePropositions={valuePropositions}
      primaryAction={{
        label: tl("Create Annotation Queue"),
        component: (
          <ActionButton
            variant="default"
            hasAccess={!disabled}
            usageLimit={usageLimit}
            onClick={onClick}
            icon={<PlusIcon size="base" aria-hidden="true" />}
            size="lg"
          >
            <span className="ml-1 text-sm font-normal">{tl("New queue")}</span>
          </ActionButton>
        ),
      }}
      secondaryAction={{
        label: tl("Learn More"),
        href: "https://langfuse.com/docs/scores/annotation",
      }}
      videoSrc="https://static.langfuse.com/prod-assets/onboarding/annotation-queue-overview-v1.mp4"
    />
  );
}
