import { serverEnvironment } from "../state/server";
import { isDispatchEnabled } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ProjectIconColor } from "@t3tools/contracts";
import {
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import { FolderCodeIcon, FolderIcon, FolderOpenIcon } from "lucide-react";
import type { ComponentType } from "react";
import { createElement, lazy, Suspense, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { projectFaviconUrlAtom, refreshProjectFaviconUrl } from "../state/assets";
import { projectIconColorClassName } from "../projectIconColors";
import { ProjectMonogram } from "./ProjectMonogram";
import { cn } from "~/lib/utils";

// All lucide icons load as one chunk, only once a project uses a lucide override.
const LucideProjectIcon = lazy(() =>
  import("../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LucideProjectIcon(props: { name: string; className: string }) {
      return createElement(lucideIconByName(props.name) ?? FolderCodeIcon, {
        className: props.className,
      });
    },
  })),
);

function DynamicProjectIconFallback() {
  return <FolderCodeIcon className="size-full text-inherit" />;
}

export type ProjectFaviconProject = Pick<
  EnvironmentProject,
  "environmentId" | "workspaceRoot" | "title" | "faviconPath" | "projectIcon"
>;
export function ProjectFavicon(input: {
  project: ProjectFaviconProject;
  sectionColor?: ProjectIconColor | undefined;
  open?: boolean;
  className?: string | undefined;
  fallbackIcon?: ComponentType<{ className?: string }> | undefined;
  /** Projects whose icon to show, in order, when this project has none. */
  fallbackProjects?: ReadonlyArray<ProjectFaviconProject>;
  /** The monogram shown when none of them has an icon. Defaults to this project's title. */
  monogramTitle?: string;
}) {
  const dispatchEnabled = useAtomValue(
    serverEnvironment.configValueAtom(input.project.environmentId),
    isDispatchEnabled,
  );
  const { project } = input;
  if (!dispatchEnabled)
    return (
      <AutomaticProjectFavicon
        {...input}
        open={false}
        fallbackIcon={input.fallbackIcon ?? FolderCodeIcon}
      />
    );
  if (input.sectionColor !== undefined) {
    return (
      <ProjectFaviconFallback
        className={cn(projectIconColorClassName(input.sectionColor), input.className)}
        icon={input.open ? FolderOpenIcon : FolderIcon}
      />
    );
  }
  if (project.projectIcon?.kind === "monogram") {
    return (
      <ProjectMonogram
        text={project.projectIcon.text}
        color={project.projectIcon.color}
        className={input.className}
      />
    );
  }
  if (project.projectIcon?.kind === "emoji") {
    return (
      <ProjectFaviconFallback
        className={input.className}
        icon={FolderCodeIcon}
        emoji={project.projectIcon.emoji}
      />
    );
  }
  if (project.projectIcon?.kind === "lucide") {
    const colorClassName = projectIconColorClassName(project.projectIcon.color);
    const iconClassName = cn(
      "inline-flex size-3.5 shrink-0 items-center justify-center",
      colorClassName,
      input.className,
    );
    return (
      <span aria-hidden="true" className={iconClassName}>
        <Suspense fallback={<DynamicProjectIconFallback />}>
          <LucideProjectIcon
            name={
              input.open && project.projectIcon.name === "folder"
                ? "folder-open"
                : project.projectIcon.name
            }
            className={cn("size-full", colorClassName)}
          />
        </Suspense>
      </span>
    );
  }
  return <AutomaticProjectFavicon {...input} />;
}

function AutomaticProjectFavicon(input: Parameters<typeof ProjectFavicon>[0]) {
  const { project } = input;
  const target = {
    environmentId: project.environmentId,
    cwd: project.workspaceRoot,
    faviconPath: project.faviconPath,
  };
  const src = useAtomValue(projectFaviconUrlAtom(target));
  const FallbackIcon = input.fallbackIcon ?? (input.open ? FolderOpenIcon : FolderIcon);

  if (!src || isProjectFaviconFallbackUrl(src)) {
    const [nextProject, ...laterProjects] = input.fallbackProjects ?? [];
    if (nextProject) {
      return (
        <ProjectFavicon
          project={nextProject}
          className={input.className}
          fallbackIcon={input.fallbackIcon}
          fallbackProjects={laterProjects}
          monogramTitle={input.monogramTitle ?? input.project.title}
        />
      );
    }
    return <ProjectFaviconFallback className={input.className} icon={FallbackIcon} />;
  }

  const cacheKey = getProjectFaviconResourceKey(
    project.environmentId,
    project.workspaceRoot,
    project.faviconPath,
  );

  return (
    <ProjectFaviconImage
      key={cacheKey}
      src={src}
      className={input.className}
      fallbackIcon={FallbackIcon}
      // An icon too large to cache inline loads from a signed URL that expires.
      onRemoteLoadError={() => refreshProjectFaviconUrl(target)}
    />
  );
}

function ProjectFaviconFallback({
  className,
  icon: Icon,
  emoji,
}: {
  readonly className?: string | undefined;
  readonly icon: ComponentType<{ className?: string }>;
  readonly emoji?: string | undefined;
}) {
  if (emoji) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center leading-none [container-type:size]",
          className,
        )}
      >
        <span className="text-[length:80cqh] leading-none">{emoji}</span>
      </span>
    );
  }

  return <Icon className={cn("size-3.5 shrink-0 text-icon-muted", className)} />;
}

function ProjectFaviconImage({
  src,
  className,
  fallbackIcon: FallbackIcon,
  onRemoteLoadError,
}: {
  readonly src: string;
  readonly className?: string | undefined;
  readonly fallbackIcon: ComponentType<{ className?: string }>;
  readonly onRemoteLoadError: () => void;
}) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(() =>
    src.startsWith("data:image/") ? src : null,
  );
  // One refresh per failure: a fresh URL for a file that cannot load would fail again.
  const [refreshedAfterError, setRefreshedAfterError] = useState(false);
  const isLoading = displayedSrc !== src;
  const handleLoadError = (failedSrc: string) => {
    setDisplayedSrc((currentSrc) => (currentSrc === failedSrc ? null : currentSrc));
    if (failedSrc.startsWith("data:") || refreshedAfterError) return;
    setRefreshedAfterError(true);
    onRemoteLoadError();
  };

  return (
    <>
      {displayedSrc === null ? (
        <ProjectFaviconFallback className={className} icon={FallbackIcon} />
      ) : null}
      {displayedSrc ? (
        <img
          src={displayedSrc}
          alt=""
          className={cn("size-3.5 shrink-0 rounded-[25%] object-contain", className)}
          onError={() => handleLoadError(displayedSrc)}
        />
      ) : null}
      {isLoading ? (
        <img
          src={src}
          alt=""
          className="hidden"
          onLoad={() => {
            setDisplayedSrc(src);
            setRefreshedAfterError(false);
          }}
          onError={() => handleLoadError(src)}
        />
      ) : null}
    </>
  );
}
