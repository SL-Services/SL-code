import { type EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { BookOpenIcon } from "lucide-react";
import { useState } from "react";

import { hubOffersEnvironment } from "~/state/hubOffers";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const NEW_SKILL = `---
name: my-skill
description: When to use this skill
---

`;

/** The Hub's own explanation (an admin-only scope, an invalid SKILL.md) when it refused. */
function failureDetail(failure: unknown): string {
  if (typeof failure === "object" && failure !== null && "detail" in failure) {
    const { detail } = failure;
    if (typeof detail === "string" && detail !== "") return detail;
  }
  return String(failure);
}

/** Opens the team's shared skills: what every teammate's agent gets, and a form to publish one. */
export function HubSkillsButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        className="w-full justify-start"
        onClick={() => setOpen(true)}
      >
        <BookOpenIcon className="me-2 size-3.5" aria-hidden />
        {gt("Team skills")}
      </Button>
      {open ? (
        <HubSkillsDialog environmentId={environmentId} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function HubSkillsDialog({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const skills = useEnvironmentQuery(
    hubOffersEnvironment.skills({ environmentId, input: {} }),
    useMessages(),
  );
  const publish = useAtomCommand(hubOffersEnvironment.publishSkill);
  const [name, setName] = useState("");
  const [project, setProject] = useState("");
  const [content, setContent] = useState(NEW_SKILL);
  const [busy, setBusy] = useState(false);

  const send = async () => {
    setBusy(true);
    const result = await publish({
      environmentId,
      input: {
        name: name.trim(),
        content,
        ...(project.trim() === "" ? {} : { project: project.trim() }),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Skill published"),
        description: gt("Teammates get it on their next sync, within a few minutes."),
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt("Could not publish the skill"),
        description: failureDetail(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{gt("Team skills")}</DialogTitle>
          <DialogDescription>
            {gt(
              "Skills published here are installed in every teammate's agent. Select one to edit it.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <ul className="space-y-1">
              {(skills.data?.skills ?? []).map((skill) => (
                <li key={`${skill.project ?? ""}/${skill.name}`}>
                  <Button
                    variant="ghost"
                    size="xs"
                    className="w-full justify-start"
                    onClick={() => {
                      setName(skill.name);
                      setProject(skill.project ?? "");
                      setContent(skill.content);
                    }}
                  >
                    <span className="me-2 truncate">{skill.name}</span>
                    <Badge variant="outline">{skill.project ?? gt("Organization")}</Badge>
                  </Button>
                </li>
              ))}
              {skills.data?.skills.length === 0 ? (
                <li className="text-xs text-muted-foreground">{gt("No shared skills yet.")}</li>
              ) : null}
            </ul>
            <div className="flex gap-2">
              <Input
                size="sm"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={gt("Skill name")}
                aria-label={gt("Skill name")}
              />
              <Input
                size="sm"
                value={project}
                onChange={(event) => setProject(event.target.value)}
                placeholder={gt("Project (empty for the whole organization)")}
                aria-label={gt("Project")}
              />
            </div>
            <Textarea
              value={content}
              onChange={(event) => setContent(event.target.value)}
              aria-label={gt("SKILL.md")}
              rows={10}
            />
            <div className="flex justify-end">
              <Button
                size="xs"
                disabled={busy || name.trim() === "" || content.trim() === ""}
                onClick={() => void send()}
              >
                {gt("Publish")}
              </Button>
            </div>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
