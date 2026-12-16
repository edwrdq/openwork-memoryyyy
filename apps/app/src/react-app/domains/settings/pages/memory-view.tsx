/** @jsxImportSource react */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, Plus, Trash2 } from "lucide-react";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { OpenworkServerClient } from "@/app/lib/openwork-server";

type MemoryType = "user" | "feedback" | "project" | "reference";
type MemoryTopic = {
  slug: string;
  title: string;
  type: MemoryType;
  summary: string;
  sensitive: boolean;
  createdAt: string;
  updatedAt: string;
  path: string;
};
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { TextInput } from "../../../design-system/text-input";
import { SettingsNotice } from "../settings-section";
import { LayoutSectionItem, LayoutSectionItemDescription, LayoutSectionItemHeader, LayoutSectionItemHeaderActions, LayoutSectionItemTitle, LayoutStack } from "../settings-layout";
import { SettingsList, SettingsListEmptyState, SettingsListItem, SettingsListItemActions, SettingsListItemContent, SettingsListItemDescription, SettingsListItemTitle } from "../settings-list";

type TopicDraft = {
  slug: string;
  isNew: boolean;
  title: string;
  type: MemoryType;
  summary: string;
  body: string;
};

function memoryTypeLabel(type: MemoryType): string {
  switch (type) {
    case "user":
      return t("memory.type_user");
    case "feedback":
      return t("memory.type_feedback");
    case "project":
      return t("memory.type_project");
    case "reference":
      return t("memory.type_reference");
    default:
      return t("memory.type_user");
  }
}

function memorySlug(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return slug || "memory";
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function MemoryRowsSkeleton() {
  return (
    <SettingsList>
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex items-center gap-3 px-3 py-2">
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-1/3" />
            <Skeleton className="h-3 w-2/3" />
          </div>
        </div>
      ))}
    </SettingsList>
  );
}

export function MemoryView(props: { client: OpenworkServerClient | null; workspaceId: string }) {
  const { client, workspaceId } = props;
  const queryClient = useQueryClient();
  const listKey = ["memory", workspaceId] as const;
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [editing, setEditing] = useState<TopicDraft | null>(null);
  const [deleteSlug, setDeleteSlug] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const list = useQuery({
    queryKey: listKey,
    enabled: Boolean(client && workspaceId),
    queryFn: async () => {
      if (!client) throw new Error(t("memory.unavailable"));
      return client.listMemory(workspaceId);
    },
  });

  const detail = useQuery({
    queryKey: ["memory", workspaceId, "topic", selectedSlug],
    enabled: Boolean(client && workspaceId && selectedSlug && !editing),
    queryFn: async () => {
      if (!client || !selectedSlug) throw new Error(t("memory.unavailable"));
      return client.readMemoryTopic(workspaceId, selectedSlug);
    },
  });

  const save = useMutation({
    mutationFn: async (draft: TopicDraft) => {
      if (!client) throw new Error(t("memory.unavailable"));
      const slug = draft.isNew ? memorySlug(draft.slug.trim() || draft.title) : draft.slug;
      return client.writeMemoryTopic(workspaceId, slug, {
        title: draft.title.trim(),
        type: draft.type,
        summary: draft.summary.trim() || undefined,
        body: draft.body,
      });
    },
    onSuccess: async (result) => {
      setEditing(null);
      setSelectedSlug(result.topic.slug);
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });

  const remove = useMutation({
    mutationFn: async (slug: string) => {
      if (!client) throw new Error(t("memory.unavailable"));
      return client.deleteMemoryTopic(workspaceId, slug);
    },
    onSuccess: async (_result, slug) => {
      setDeleteSlug(null);
      setEditing(null);
      if (selectedSlug === slug) setSelectedSlug(null);
      setActionError(null);
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });

  const updateSettings = useMutation({
    mutationFn: async (includeSensitive: boolean) => {
      if (!client) throw new Error(t("memory.unavailable"));
      return client.updateMemorySettings(workspaceId, includeSensitive);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: listKey });
    },
  });

  const startNew = () => {
    save.reset();
    setActionError(null);
    setSelectedSlug(null);
    setEditing({ slug: "", isNew: true, title: "", type: "user", summary: "", body: "" });
  };

  const beginEdit = async (topic: MemoryTopic) => {
    if (!client) return;
    save.reset();
    setActionError(null);
    try {
      const cached = selectedSlug === topic.slug && detail.data && detail.data.topic.slug === topic.slug ? detail.data : null;
      const file = cached ?? await client.readMemoryTopic(workspaceId, topic.slug);
      setSelectedSlug(topic.slug);
      setEditing({ slug: topic.slug, isNew: false, title: file.topic.title, type: file.topic.type, summary: file.topic.summary, body: file.body });
    } catch (error) {
      setActionError(errorText(error, t("memory.load_failed")));
    }
  };

  const updateDraft = (patch: Partial<TopicDraft>) => {
    setEditing((current) => (current ? { ...current, ...patch } : current));
  };

  if (!client || !workspaceId) {
    return <SettingsNotice>{t("memory.unavailable")}</SettingsNotice>;
  }

  const data = list.data;
  const topics = data?.topics ?? [];
  const selectedTopic = selectedSlug ? topics.find((topic) => topic.slug === selectedSlug) ?? null : null;
  const typeItems = [
    { value: "user", label: t("memory.type_user") },
    { value: "feedback", label: t("memory.type_feedback") },
    { value: "project", label: t("memory.type_project") },
    { value: "reference", label: t("memory.type_reference") },
  ];

  return (
    <LayoutStack>
      <LayoutSectionItem>
        <LayoutSectionItemHeader>
          <LayoutSectionItemTitle>{t("memory.topics_title")}</LayoutSectionItemTitle>
          <LayoutSectionItemDescription>{t("memory.topics_description")}</LayoutSectionItemDescription>
          <LayoutSectionItemHeaderActions>
            <Button size="sm" onClick={startNew}>
              <Plus className="size-4" />
              {t("memory.new_topic")}
            </Button>
          </LayoutSectionItemHeaderActions>
        </LayoutSectionItemHeader>

        {data?.index.overCap ? <SettingsNotice>{t("memory.over_cap")}</SettingsNotice> : null}
        {list.isPending ? (
          <MemoryRowsSkeleton />
        ) : list.isError ? (
          <SettingsNotice tone="error">
            {errorText(list.error, t("memory.load_failed"))}{" "}
            <Button variant="link" size="xs" onClick={() => void list.refetch()}>{t("memory.try_again")}</Button>
          </SettingsNotice>
        ) : topics.length === 0 ? (
          <SettingsListEmptyState>{t("memory.empty")}</SettingsListEmptyState>
        ) : (
          <SettingsList>
            {topics.map((topic) => (
              <SettingsListItem key={topic.slug} className={cn("min-h-11", selectedSlug === topic.slug && "border-border bg-muted/20")}>
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  onClick={() => {
                    setSelectedSlug(topic.slug);
                    setEditing(null);
                    setActionError(null);
                  }}
                >
                  <SettingsListItemContent>
                    <div className="flex items-center gap-2">
                      <SettingsListItemTitle>{topic.title}</SettingsListItemTitle>
                      <span className="shrink-0 rounded-md border border-dls-border px-1.5 py-0.5 text-[11px] text-dls-secondary">{memoryTypeLabel(topic.type)}</span>
                      {topic.sensitive ? <Lock className="size-3.5 shrink-0 text-dls-secondary" aria-label={t("memory.sensitive_label")} /> : null}
                    </div>
                    <SettingsListItemDescription>{topic.summary}</SettingsListItemDescription>
                  </SettingsListItemContent>
                </button>
                <SettingsListItemActions>
                  <Button variant="ghost" size="sm" onClick={() => void beginEdit(topic)}>{t("common.edit")}</Button>
                  <Button variant="ghost" size="sm" onClick={() => setDeleteSlug(topic.slug)} aria-label={t("memory.delete_topic")}>{t("memory.delete")}</Button>
                </SettingsListItemActions>
              </SettingsListItem>
            ))}
          </SettingsList>
        )}
        {actionError ? <SettingsNotice tone="error">{actionError}</SettingsNotice> : null}
      </LayoutSectionItem>

      {editing ? (
        <LayoutSectionItem>
          <LayoutSectionItemTitle>{editing.isNew ? t("memory.new_topic") : t("memory.edit_topic")}</LayoutSectionItemTitle>
          <div className="flex flex-col gap-3">
            {editing.isNew ? (
              <TextInput
                label={t("memory.slug_label")}
                value={editing.slug}
                placeholder={memorySlug(editing.title || "memory")}
                onChange={(event) => updateDraft({ slug: event.currentTarget.value })}
                hint={t("memory.slug_hint", { slug: memorySlug(editing.slug.trim() || editing.title) })}
              />
            ) : null}
            <TextInput
              label={t("memory.title_label")}
              value={editing.title}
              onChange={(event) => updateDraft({ title: event.currentTarget.value })}
            />
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-dls-secondary">{t("memory.type_label")}</span>
              <Select
                value={editing.type}
                items={typeItems}
                onValueChange={(value) => {
                  if (value === "user" || value === "feedback" || value === "project" || value === "reference") updateDraft({ type: value });
                }}
              >
                <SelectTrigger aria-label={t("memory.type_label")} className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {typeItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <TextInput
              label={t("memory.summary_label")}
              value={editing.summary}
              onChange={(event) => updateDraft({ summary: event.currentTarget.value })}
            />
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-dls-secondary">{t("memory.body_label")}</span>
              <Textarea
                aria-label={t("memory.body_label")}
                value={editing.body}
                className="min-h-48"
                onChange={(event) => updateDraft({ body: event.currentTarget.value })}
              />
            </div>
          </div>
          {save.isError ? <SettingsNotice tone="error">{errorText(save.error, t("memory.save_failed"))}</SettingsNotice> : null}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              disabled={!editing.title.trim() || save.isPending}
              onClick={() => save.mutate(editing)}
            >
              {save.isPending ? t("memory.saving") : t("memory.save_topic")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                save.reset();
                setEditing(null);
                setActionError(null);
              }}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </LayoutSectionItem>
      ) : selectedSlug && selectedTopic ? (
        <LayoutSectionItem>
          {detail.isPending ? (
            <MemoryRowsSkeleton />
          ) : detail.isError ? (
            <SettingsNotice tone="error">{errorText(detail.error, t("memory.load_failed"))}</SettingsNotice>
          ) : (
            <>
              <LayoutSectionItemHeader>
                <LayoutSectionItemTitle>{detail.data.topic.title}</LayoutSectionItemTitle>
                <LayoutSectionItemDescription>
                  {detail.data.topic.path} ({memoryTypeLabel(detail.data.topic.type)})
                </LayoutSectionItemDescription>
                <LayoutSectionItemHeaderActions>
                  <Button variant="ghost" size="sm" onClick={() => void beginEdit(detail.data.topic)}>{t("common.edit")}</Button>
                  <Button variant="ghost" size="sm" onClick={() => setDeleteSlug(detail.data.topic.slug)}>
                    <Trash2 className="size-4" />
                    {t("memory.delete")}
                  </Button>
                </LayoutSectionItemHeaderActions>
              </LayoutSectionItemHeader>
              {detail.data.topic.sensitive ? (
                <SettingsNotice>
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="size-3.5" />
                    {t("memory.sensitive_notice")}
                  </span>
                </SettingsNotice>
              ) : null}
              <div className="whitespace-pre-wrap px-3 text-sm leading-relaxed text-dls-text">{detail.data.body || t("memory.empty_body")}</div>
            </>
          )}
        </LayoutSectionItem>
      ) : null}

      <LayoutSectionItem>
        <SettingsListItem>
          <SettingsListItemContent>
            <SettingsListItemTitle>{t("memory.include_sensitive_title")}</SettingsListItemTitle>
            <SettingsListItemDescription className="whitespace-normal">
              {t("memory.include_sensitive_description")}
            </SettingsListItemDescription>
          </SettingsListItemContent>
          <SettingsListItemActions>
            <Switch
              aria-label={t("memory.include_sensitive_title")}
              checked={data?.settings.includeSensitive === true}
              disabled={!data || updateSettings.isPending}
              onCheckedChange={(checked) => updateSettings.mutate(checked)}
            />
          </SettingsListItemActions>
        </SettingsListItem>
        {updateSettings.isError ? <SettingsNotice tone="error">{errorText(updateSettings.error, t("memory.save_failed"))}</SettingsNotice> : null}
      </LayoutSectionItem>

      <AlertDialog open={deleteSlug !== null} onOpenChange={(open) => { if (!open) setDeleteSlug(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("memory.delete_title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("memory.delete_description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="outline">{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleteSlug) remove.mutate(deleteSlug);
              }}
            >
              {t("memory.delete_confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </LayoutStack>
  );
}
