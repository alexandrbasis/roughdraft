import type { JSONContent } from "@tiptap/core";
import type { Mark as ProseMirrorMark } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { buildLocationForLinkedMarkdownDocument } from "./app-navigation";
import { CommentAssetContext, CommentUploadContext } from "./CommentBody";
import {
  CommentEditorList,
  type CommentEditorState,
} from "./CommentEditorList";
import {
  type CriticChangeAttrs,
  type CriticComment,
  createCriticChange,
  createCriticComment,
  criticMarkdownHasReviewRail,
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
  getCommentDescendantIds,
} from "./critic-markup";
import {
  type CriticChangeRailItem,
  DocumentReviewRail,
} from "./DocumentReviewRail";
import {
  getPreferredCommentId,
  getRootThreadIdForCommentId,
  parseCommentIds,
} from "./document-comments";
import {
  type DocumentOutlineHeading,
  getDocumentOutline,
  type MarkdownCodeEditorNavigation,
} from "./document-outline";
import { EditorContextMenu } from "./EditorContextMenu";
import {
  commentHighlightPluginKey,
  createEditorExtensions,
  criticChangeHighlightPluginKey,
  SUGGESTED_PARAGRAPH_SENTINEL,
} from "./editor-extensions";
import { cn } from "./lib/utils";
import { MarkdownCodeEditor } from "./MarkdownCodeEditor";
import { toHtml } from "./markdown";
import { revealMermaidSourceForPosition } from "./mermaid-selection";
import {
  createSerializedSaveQueue,
  type SerializedSaveQueue,
} from "./serialized-saving";
import type { Page, StorageBackend } from "./storage";
import { useCommentAnchorLayout } from "./useCommentAnchorLayout";
import { useCommentDock } from "./useCommentDock";
import { useReviewLayoutShiftAnimation } from "./useReviewLayoutShiftAnimation";

export type DocumentSaveState = "saved" | "unsaved" | "saving" | "error";
export const DOCUMENT_AUTOSAVE_DELAY_MS = 10_000;
const OUTLINE_UPDATE_DELAY_MS = 200;

export type ManualSaveResult =
  | { status: "saved" }
  | { status: "blocked" }
  | { status: "error"; error: unknown };

export interface DocumentSaveController {
  flushSave: () => Promise<ManualSaveResult>;
  retrySave: () => Promise<ManualSaveResult>;
}

type EditorViewMode = "rich-text" | "code";
export type DocumentInteractionMode = "viewing" | "suggesting" | "editing";

interface PageCardProps {
  page: Page;
  activeDocumentPath?: string | null;
  selected?: boolean;
  layout?: "default" | "embedded-demo";
  focusRequestKey?: string | null;
  onSave: (id: string, content: string) => Promise<void>;
  onSaveStateChange?: (state: DocumentSaveState) => void;
  onAutosaveDeadlineChange?: (deadline: number | null) => void;
  editorViewMode?: EditorViewMode;
  interactionMode?: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCodeNavigationReady?: (
    navigation: MarkdownCodeEditorNavigation | null,
  ) => void;
  onOutlineChange?: (headings: DocumentOutlineHeading[]) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
  onDirtyStateChange?: (isDirty: boolean) => void;
  onLocalContentChange?: (markdown: string) => void;
  onSaveControllerChange?: (controller: DocumentSaveController | null) => void;
  saveBlocked?: boolean;
  forceResetKey?: string | null;
  initiallyDirty?: boolean;
}

interface PageCardEditorSurfaceProps {
  page: Page;
  activeDocumentPath: string | null;
  selected: boolean;
  layout: "default" | "embedded-demo";
  focusRequestKey: string | null;
  onSave: (id: string, content: string) => Promise<void>;
  onSaveStateChange: (state: DocumentSaveState) => void;
  onAutosaveDeadlineChange?: (deadline: number | null) => void;
  editorViewMode: EditorViewMode;
  interactionMode: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCodeNavigationReady?: (
    navigation: MarkdownCodeEditorNavigation | null,
  ) => void;
  onOutlineChange?: (headings: DocumentOutlineHeading[]) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
  onDirtyStateChange?: (isDirty: boolean) => void;
  onLocalContentChange?: (markdown: string) => void;
  onSaveControllerChange?: (controller: DocumentSaveController | null) => void;
  saveBlocked?: boolean;
  forceResetKey?: string | null;
  initiallyDirty: boolean;
}

interface RichTextEditorSurfaceProps {
  page: Page;
  activeDocumentPath: string | null;
  selected: boolean;
  layout: "default" | "embedded-demo";
  focusRequestKey: string | null;
  sourceMarkdown: string;
  onMarkdownChange: (markdown: string) => void;
  interactionMode: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
}

interface CodeEditorSurfaceProps {
  markdown: string;
  hasCommentRailSpace: boolean;
  interactionMode: DocumentInteractionMode;
  layout: "default" | "embedded-demo";
  onMarkdownChange: (markdown: string) => void;
  onNavigationReady?: (navigation: MarkdownCodeEditorNavigation | null) => void;
}

export interface DraftSuggestionState {
  type: "insertion" | "replacement";
  from: number;
  to: number;
  sourceText: string;
  text: string;
}

function areCommentIdListsEqual(
  current: string[] | null | undefined,
  next: string[] | null | undefined,
) {
  if (!current || !next) return current === next;
  if (current.length !== next.length) return false;
  return current.every((commentId, index) => commentId === next[index]);
}

function getSelectionCommentIds(editor: Editor | null): string[] {
  if (!editor) return [];

  const directAttributes = editor.getAttributes("commentRef").commentIds;

  if (Array.isArray(directAttributes) && directAttributes.length > 0) {
    return directAttributes;
  }

  const { from, to, empty, $from } = editor.state.selection;
  const commentIds = new Set<string>();

  if (empty) {
    for (const mark of $from.marks()) {
      if (mark.type.name !== "commentRef") continue;

      for (const commentId of mark.attrs.commentIds ?? []) {
        commentIds.add(commentId);
      }
    }
  } else {
    editor.state.doc.nodesBetween(from, to, (node) => {
      if (!node.isText) return;

      for (const mark of node.marks) {
        if (mark.type.name !== "commentRef") continue;

        for (const commentId of mark.attrs.commentIds ?? []) {
          commentIds.add(commentId);
        }
      }
    });
  }

  return [...commentIds];
}

function getSelectionCriticChangeIds(editor: Editor | null): string[] {
  if (!editor) return [];

  const directChangeId = editor.getAttributes("criticChange").changeId;

  if (typeof directChangeId === "string" && directChangeId.length > 0) {
    return [directChangeId];
  }

  const { from, to, empty, $from } = editor.state.selection;
  const changeIds = new Set<string>();

  if (empty) {
    for (const mark of $from.marks()) {
      if (mark.type.name !== "criticChange") continue;
      if (typeof mark.attrs.changeId === "string") {
        changeIds.add(mark.attrs.changeId);
      }
    }
  } else {
    editor.state.doc.nodesBetween(from, to, (node) => {
      if (!node.isText) return;

      for (const mark of node.marks) {
        if (mark.type.name !== "criticChange") continue;
        if (typeof mark.attrs.changeId === "string") {
          changeIds.add(mark.attrs.changeId);
        }
      }
    });
  }

  return [...changeIds];
}

function getPreferredCriticChangeId(
  changeIds: string[],
  currentChangeId: string | null,
): string | null {
  if (currentChangeId && changeIds.includes(currentChangeId)) {
    return currentChangeId;
  }

  return changeIds[0] ?? null;
}

function findCommentRange(editor: Editor | null, commentId: string) {
  if (!editor) return null;

  const commentMarkType = editor.state.schema.marks.commentRef;
  if (!commentMarkType) return null;

  let from: number | null = null;
  let to: number | null = null;
  let closed = false;

  editor.state.doc.descendants((node, pos) => {
    if (closed) return false;
    if (!node.isText) return;

    const hasCommentId = node.marks.some(
      (mark) =>
        mark.type === commentMarkType &&
        Array.isArray(mark.attrs.commentIds) &&
        mark.attrs.commentIds.includes(commentId),
    );

    if (!hasCommentId) {
      if (from != null && to != null && pos >= to) {
        closed = true;
      }
      return;
    }

    if (from == null || to == null) {
      from = pos;
      to = pos + node.nodeSize;
      return;
    }

    if (pos <= to) {
      to = pos + node.nodeSize;
      return;
    }

    closed = true;
  });

  if (from == null || to == null) return null;

  return { from, to };
}

function findCommentAnchorElement(editor: Editor | null, commentId: string) {
  if (!editor) return null;

  const anchors = editor.view.dom.querySelectorAll<HTMLElement>(
    ".comment-anchor[data-comment-ids]",
  );

  return (
    [...anchors].find((anchor) =>
      parseCommentIds(anchor.dataset.commentIds).includes(commentId),
    ) ?? null
  );
}

function getAnchorCommentIds(
  editor: Editor | null,
  commentId: string,
): string[] {
  const anchorElement = findCommentAnchorElement(editor, commentId);
  if (!anchorElement) return [];
  return parseCommentIds(anchorElement.dataset.commentIds);
}

function addCommentIdsToAnchor(
  editor: Editor | null,
  anchorCommentId: string,
  commentIdsToAdd: string[],
): string[] | null {
  if (!editor) return null;

  const commentMarkType = editor.state.schema.marks.commentRef;
  const anchorCommentIds = getAnchorCommentIds(editor, anchorCommentId);
  const nextCommentIds = [
    ...new Set([...anchorCommentIds, ...commentIdsToAdd]),
  ];
  if (!commentMarkType || anchorCommentIds.length === 0) return null;

  let found = false;
  const tr = editor.state.tr;

  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return;

    const mark = node.marks.find(
      (candidate) =>
        candidate.type === commentMarkType &&
        Array.isArray(candidate.attrs.commentIds) &&
        candidate.attrs.commentIds.includes(anchorCommentId),
    );

    if (!mark) return;

    found = true;

    const from = pos;
    const to = pos + node.nodeSize;
    tr.removeMark(from, to, commentMarkType);
    tr.addMark(
      from,
      to,
      commentMarkType.create({ ...mark.attrs, commentIds: nextCommentIds }),
    );
  });

  if (!found) return null;

  editor.view.dispatch(tr);
  return nextCommentIds;
}

function getDocumentCriticChanges(
  editor: Editor,
): Array<Pick<CriticChangeAttrs, "changeId">> {
  const changes = new Map<string, Pick<CriticChangeAttrs, "changeId">>();

  editor.state.doc.descendants((node) => {
    if (!node.isText && node.type.name !== "hardBreak") return;

    for (const mark of node.marks) {
      if (mark.type.name !== "criticChange") continue;
      if (typeof mark.attrs.changeId !== "string") continue;

      changes.set(mark.attrs.changeId, { changeId: mark.attrs.changeId });
    }
  });

  return [...changes.values()];
}

function getSuggestionFormattingMarks(editor: Editor): ProseMirrorMark[] {
  return (
    editor.state.storedMarks ?? editor.state.selection.$from.marks()
  ).filter(
    (mark) =>
      mark.type.name !== "criticChange" && mark.type.name !== "commentRef",
  );
}

function getReusableSuggestionInputMark(
  editor: Editor,
  position: number,
): ProseMirrorMark | null {
  const markType = editor.state.schema.marks.criticChange;
  if (!markType) return null;

  const isReusableSuggestionMark = (mark: ProseMirrorMark) =>
    mark.type === markType &&
    (mark.attrs.kind === "addition" || mark.attrs.kind === "substitution-new");
  const $position = editor.state.doc.resolve(position);
  const previousMark = $position.nodeBefore?.marks.find(
    isReusableSuggestionMark,
  );

  if (previousMark) return previousMark;

  return $position.nodeAfter?.marks.find(isReusableSuggestionMark) ?? null;
}

function getReusableSuggestionDeletionMark(
  editor: Editor,
  from: number,
  to: number,
): ProseMirrorMark | null {
  const markType = editor.state.schema.marks.criticChange;
  if (!markType) return null;

  const isReusableDeletionMark = (mark: ProseMirrorMark) =>
    mark.type === markType && mark.attrs.kind === "deletion";
  const beforeRange = editor.state.doc
    .resolve(from)
    .nodeBefore?.marks.find(isReusableDeletionMark);

  if (beforeRange) return beforeRange;

  return (
    editor.state.doc
      .resolve(to)
      .nodeAfter?.marks.find(isReusableDeletionMark) ?? null
  );
}

function getDocumentCriticChangeRailItems(
  editor: Editor | null,
  comments: ReadonlyMap<string, CriticComment>,
): CriticChangeRailItem[] {
  if (!editor) return [];

  const changes = new Map<string, CriticChangeRailItem>();
  const anchors = new Map<
    string,
    {
      anchorTop: number;
      anchorBottom: number;
    }
  >();
  let editorElement: HTMLElement;

  try {
    editorElement = editor.view.dom as HTMLElement;
  } catch {
    return [];
  }

  const changeElements = editorElement.querySelectorAll<HTMLElement>(
    ".critic-change[data-critic-change-id]",
  );
  const editorRect = editorElement.getBoundingClientRect();

  for (const element of changeElements) {
    const changeId = element.dataset.criticChangeId;
    if (!changeId) continue;

    const rect = element.getBoundingClientRect();
    const existing = anchors.get(changeId);
    const anchorTop = rect.top - editorRect.top;
    const anchorBottom = rect.bottom - editorRect.top;

    if (existing) {
      existing.anchorTop = Math.min(existing.anchorTop, anchorTop);
      existing.anchorBottom = Math.max(existing.anchorBottom, anchorBottom);
    } else {
      anchors.set(changeId, {
        anchorTop,
        anchorBottom,
      });
    }
  }

  editor.state.doc.descendants((node) => {
    if (!node.isText && node.type.name !== "hardBreak") return;

    const changeMark = node.marks.find(
      (mark) =>
        mark.type.name === "criticChange" &&
        typeof mark.attrs.changeId === "string",
    );
    if (!changeMark) return;

    const change = changeMark.attrs as CriticChangeAttrs;
    const changeId = change.changeId;
    const kind =
      change.kind === "substitution-new" ? "substitution-old" : change.kind;
    const existing =
      changes.get(changeId) ??
      ({
        changeId,
        change,
        kind,
        oldText: "",
        newText: "",
        commentIds: [],
        anchorTop: anchors.get(changeId)?.anchorTop ?? 0,
        anchorBottom: anchors.get(changeId)?.anchorBottom ?? 24,
      } satisfies CriticChangeRailItem);

    existing.change = {
      ...change,
      kind,
    };
    existing.kind = kind;

    const changeText = node.isText ? (node.text ?? "") : "Line break";
    if (change.kind === "addition" || change.kind === "substitution-new") {
      existing.newText += changeText;
    } else {
      existing.oldText += changeText;
    }

    for (const mark of node.marks) {
      if (mark.type.name !== "commentRef") continue;
      if (!Array.isArray(mark.attrs.commentIds)) continue;

      existing.commentIds = [
        ...new Set([...existing.commentIds, ...mark.attrs.commentIds]),
      ];
    }

    changes.set(changeId, existing);
  });

  for (const change of changes.values()) {
    const rootCommentIds = [...comments.values()]
      .filter((comment) => comment.parentCommentId === change.changeId)
      .map((comment) => comment.id);
    const descendantIds = rootCommentIds.flatMap((commentId) =>
      getCommentDescendantIds(commentId, comments),
    );

    change.commentIds = [
      ...new Set([...change.commentIds, ...rootCommentIds, ...descendantIds]),
    ];
  }

  return [...changes.values()].sort(
    (left, right) => left.anchorTop - right.anchorTop,
  );
}

function getCriticChangeRange(editor: Editor | null, changeId: string) {
  if (!editor) return null;

  let from: number | null = null;
  let to: number | null = null;

  editor.state.doc.descendants((node, pos) => {
    if (!node.isText && node.type.name !== "hardBreak") return;

    const hasChange = node.marks.some(
      (mark) =>
        mark.type.name === "criticChange" && mark.attrs.changeId === changeId,
    );
    if (!hasChange) return;

    from = from == null ? pos : Math.min(from, pos);
    to = to == null ? pos + node.nodeSize : Math.max(to, pos + node.nodeSize);
  });

  if (from == null || to == null) return null;

  return { from, to };
}

function addCommentIdsToCriticChange(
  editor: Editor | null,
  changeId: string,
  commentIdsToAdd: string[],
) {
  if (!editor) return false;

  const commentMarkType = editor.state.schema.marks.commentRef;
  if (!commentMarkType) return false;

  let found = false;
  const tr = editor.state.tr;

  editor.state.doc.descendants((node, pos) => {
    if (!node.isText && node.type.name !== "hardBreak") return;

    const hasChange = node.marks.some(
      (mark) =>
        mark.type.name === "criticChange" && mark.attrs.changeId === changeId,
    );
    if (!hasChange) return;

    found = true;
    const existingMark = node.marks.find(
      (mark) => mark.type === commentMarkType,
    );
    const existingCommentIds = Array.isArray(existingMark?.attrs.commentIds)
      ? existingMark.attrs.commentIds
      : [];
    const nextCommentIds = [
      ...new Set([...existingCommentIds, ...commentIdsToAdd]),
    ];
    const from = pos;
    const to = pos + node.nodeSize;

    if (existingMark) {
      tr.removeMark(from, to, commentMarkType);
    }
    tr.addMark(
      from,
      to,
      commentMarkType.create({ commentIds: nextCommentIds }),
    );
  });

  if (!found) return false;

  editor.view.dispatch(tr);
  return true;
}

export function shouldDismissCommentThread(target: EventTarget | null) {
  if (!(target instanceof Element)) return true;

  return !target.closest(
    '[data-comment-thread-container="true"], [data-suggestion-thread-container="true"], .comment-anchor[data-comment-ids], .critic-change[data-critic-change-id]',
  );
}

const RichTextEditorSurface = memo(function RichTextEditorSurface({
  page,
  activeDocumentPath,
  selected,
  layout,
  focusRequestKey,
  sourceMarkdown,
  onMarkdownChange,
  interactionMode,
  backend,
  onEditorReady,
  onCommentRailPresenceChange,
}: RichTextEditorSurfaceProps) {
  const editorRef = useRef<Editor | null>(null);
  const criticChangeFrameRef = useRef<number | null>(null);
  const interactionModeRef = useRef<DocumentInteractionMode>(interactionMode);
  const commentsRef = useRef<Map<string, CriticComment>>(new Map());
  const suppressNextMarkdownUpdateRef = useRef(false);
  const lastFocusRequestKeyRef = useRef<string | null>(null);
  const selectedCommentIdRef = useRef<string | null>(null);
  const selectedChangeIdRef = useRef<string | null>(null);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(
    null,
  );
  const [hoveredCommentId, setHoveredCommentId] = useState<string | null>(null);
  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(null);
  const [hoveredChangeId, setHoveredChangeId] = useState<string | null>(null);
  const [criticChanges, setCriticChanges] = useState<CriticChangeRailItem[]>(
    [],
  );
  const [draftSuggestion, setDraftSuggestion] =
    useState<DraftSuggestionState | null>(null);
  const [pendingFocusCommentId, setPendingFocusCommentId] = useState<
    string | null
  >(null);
  const [newCommentDraftIds, setNewCommentDraftIds] = useState<string[]>([]);
  const commentUploadCount = useContext(CommentUploadContext);

  const resolveFileUrl = useCallback(
    (path: string) => backend.resolveFileUrl(path),
    [backend],
  );
  const resolveLinkUrl = useCallback(
    (path: string) =>
      buildLocationForLinkedMarkdownDocument({
        projectPath: backend.info.projectPath,
        currentDocumentPath: activeDocumentPath,
        href: path,
      }),
    [activeDocumentPath, backend],
  );

  const parsedContent = useMemo(
    () =>
      criticMarkdownToEditorState(sourceMarkdown, {
        resolveFileUrl,
        resolveLinkUrl,
      }),
    [resolveFileUrl, resolveLinkUrl, sourceMarkdown],
  );
  const [comments, setComments] = useState<Map<string, CriticComment>>(
    () => parsedContent.comments,
  );
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>(
    {},
  );
  const [editingCommentIds, setEditingCommentIds] = useState<string[]>([]);
  const commentEditorState: CommentEditorState = {
    drafts: commentDrafts,
    setDrafts: setCommentDrafts,
    editingCommentIds,
    setEditingCommentIds,
  };

  useEffect(() => {
    const validCommentIds = new Set(comments.keys());
    setCommentDrafts((current) => {
      const next = Object.fromEntries(
        Object.entries(current).filter(([id]) => validCommentIds.has(id)),
      );
      return Object.keys(next).length === Object.keys(current).length
        ? current
        : next;
    });
    setEditingCommentIds((current) => {
      const next = current.filter((id) => validCommentIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [comments]);
  const frontmatterRef = useRef<string | null>(parsedContent.frontmatter);
  const endmatterRef = useRef<string | null>(parsedContent.endmatter);

  useEffect(() => {
    commentsRef.current = comments;
  }, [comments]);

  useEffect(() => {
    interactionModeRef.current = interactionMode;
  }, [interactionMode]);

  useEffect(() => {
    onCommentRailPresenceChange?.(
      comments.size > 0 || criticChanges.length > 0,
    );
  }, [comments.size, criticChanges.length, onCommentRailPresenceChange]);

  const emitMarkdownChange = useCallback(
    (doc?: JSONContent, nextComments?: Map<string, CriticComment>) => {
      const currentEditor = editorRef.current;
      const currentDoc = doc ?? currentEditor?.getJSON();
      if (!currentDoc) return;

      onMarkdownChange(
        editorStateToCriticMarkdown(
          currentDoc,
          nextComments ?? commentsRef.current,
          {
            frontmatter: frontmatterRef.current,
            endmatter: endmatterRef.current,
          },
        ),
      );
    },
    [onMarkdownChange],
  );

  const insertFiles = useCallback(
    async (files: File[]) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || files.length === 0) return;

      const assets = await Promise.all(
        files.map((file) => backend.saveAsset(file)),
      );
      const markdown = assets
        .map((asset, index) => {
          const file = files[index];
          if (asset.mimeType.startsWith("image/")) {
            return `![${file?.name || "Image"}](${asset.markdownPath})`;
          }
          return `[${file?.name || "Attachment"}](${asset.markdownPath})`;
        })
        .join("\n\n");

      currentEditor
        .chain()
        .focus()
        .insertContent(
          toHtml(markdown, {
            resolveFileUrl,
            resolveLinkUrl,
          }),
        )
        .run();
    },
    [backend, resolveFileUrl, resolveLinkUrl],
  );

  const refreshCriticChanges = useCallback(() => {
    if (criticChangeFrameRef.current != null) {
      cancelAnimationFrame(criticChangeFrameRef.current);
    }

    criticChangeFrameRef.current = requestAnimationFrame(() => {
      criticChangeFrameRef.current = null;
      setCriticChanges(
        getDocumentCriticChangeRailItems(
          editorRef.current,
          commentsRef.current,
        ),
      );
    });
  }, []);

  useEffect(() => {
    return () => {
      if (criticChangeFrameRef.current != null) {
        cancelAnimationFrame(criticChangeFrameRef.current);
      }
    };
  }, []);

  const editor = useEditor(
    {
      extensions: createEditorExtensions("Start writing..."),
      content: parsedContent.doc,
      immediatelyRender: false,
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: {
          class: "tiptap min-h-[70vh]",
        },
        handleDrop: (_view, event) => {
          const files = Array.from(event.dataTransfer?.files ?? []);
          if (files.length === 0) return false;
          event.preventDefault();
          void insertFiles(files);
          return true;
        },
        handlePaste: (view, event) => {
          const files = Array.from(event.clipboardData?.files ?? []);
          if (files.length > 0) {
            event.preventDefault();
            void insertFiles(files);
            return true;
          }

          if (interactionModeRef.current !== "suggesting") return false;

          const text = event.clipboardData?.getData("text/plain");
          if (!text) return false;

          const currentEditor = editorRef.current;
          if (!currentEditor) return false;

          event.preventDefault();

          const { selection } = view.state;
          const from = selection.from;
          const to = selection.to;
          const tr = view.state.tr;

          if (from !== to) {
            const criticMarkType = view.state.schema.marks.criticChange;
            const isAdditionKind = (m: ProseMirrorMark) =>
              m.type === criticMarkType &&
              (m.attrs.kind === "addition" ||
                m.attrs.kind === "substitution-new");

            type Segment = {
              from: number;
              to: number;
              isAddition: boolean;
            };
            const segments: Segment[] = [];
            view.state.doc.nodesBetween(from, to, (node, pos) => {
              if (!node.isText) return;
              const segFrom = Math.max(pos, from);
              const segTo = Math.min(pos + node.nodeSize, to);
              if (segFrom >= segTo) return;
              const isAdd = node.marks.some(isAdditionKind);
              const prev = segments[segments.length - 1];
              if (prev && prev.isAddition === isAdd && prev.to === segFrom) {
                prev.to = segTo;
              } else {
                segments.push({
                  from: segFrom,
                  to: segTo,
                  isAddition: isAdd,
                });
              }
            });

            const hasOriginalText = segments.some((s) => !s.isAddition);

            if (hasOriginalText) {
              const oldChange = createCriticChange(
                "substitution-old",
                undefined,
                {
                  existingChanges: getDocumentCriticChanges(currentEditor),
                },
              );
              const newMark = view.state.schema.marks.criticChange.create({
                ...oldChange,
                kind: "substitution-new",
              });

              for (const seg of [...segments].reverse()) {
                if (seg.isAddition) {
                  tr.delete(seg.from, seg.to);
                } else {
                  tr.addMark(
                    seg.from,
                    seg.to,
                    view.state.schema.marks.criticChange.create(oldChange),
                  );
                }
              }

              const insertPos = tr.mapping.map(to, -1);
              tr.insert(
                insertPos,
                view.state.schema.text(text, [
                  ...getSuggestionFormattingMarks(currentEditor),
                  newMark,
                ]),
              );
              tr.setSelection(
                TextSelection.create(tr.doc, insertPos + text.length),
              );
            } else {
              for (const seg of [...segments].reverse()) {
                tr.delete(seg.from, seg.to);
              }
              const insertPos = tr.mapping.map(from, -1);
              const existingMark = getReusableSuggestionInputMark(
                currentEditor,
                insertPos,
              );
              const mark =
                existingMark ??
                view.state.schema.marks.criticChange.create(
                  createCriticChange("addition", undefined, {
                    existingChanges: getDocumentCriticChanges(currentEditor),
                  }),
                );
              tr.insert(
                insertPos,
                view.state.schema.text(text, [
                  ...getSuggestionFormattingMarks(currentEditor),
                  mark,
                ]),
              );
              tr.setSelection(
                TextSelection.create(tr.doc, insertPos + text.length),
              );
            }
          } else {
            const existingMark = getReusableSuggestionInputMark(
              currentEditor,
              from,
            );
            const mark =
              existingMark ??
              view.state.schema.marks.criticChange.create(
                createCriticChange("addition", undefined, {
                  existingChanges: getDocumentCriticChanges(currentEditor),
                }),
              );
            tr.insert(
              from,
              view.state.schema.text(text, [
                ...getSuggestionFormattingMarks(currentEditor),
                mark,
              ]),
            );
            tr.setSelection(TextSelection.create(tr.doc, from + text.length));
          }

          view.dispatch(tr.scrollIntoView());
          return true;
        },
        handleTextInput: (view, from, to, text) => {
          if (interactionModeRef.current !== "suggesting") return false;
          if (!text) return false;

          const currentEditor = editorRef.current;
          if (!currentEditor) return false;

          const tr = view.state.tr;

          if (from !== to) {
            const criticMarkType = view.state.schema.marks.criticChange;
            const isAdditionKind = (m: ProseMirrorMark) =>
              m.type === criticMarkType &&
              (m.attrs.kind === "addition" ||
                m.attrs.kind === "substitution-new");

            type Segment = {
              from: number;
              to: number;
              isAddition: boolean;
            };
            const segments: Segment[] = [];
            view.state.doc.nodesBetween(from, to, (node, pos) => {
              if (!node.isText) return;
              const segFrom = Math.max(pos, from);
              const segTo = Math.min(pos + node.nodeSize, to);
              if (segFrom >= segTo) return;
              const isAdd = node.marks.some(isAdditionKind);
              const prev = segments[segments.length - 1];
              if (prev && prev.isAddition === isAdd && prev.to === segFrom) {
                prev.to = segTo;
              } else {
                segments.push({
                  from: segFrom,
                  to: segTo,
                  isAddition: isAdd,
                });
              }
            });

            const hasOriginalText = segments.some((s) => !s.isAddition);

            if (hasOriginalText) {
              const oldChange = createCriticChange(
                "substitution-old",
                undefined,
                {
                  existingChanges: getDocumentCriticChanges(currentEditor),
                },
              );
              const newMark = view.state.schema.marks.criticChange.create({
                ...oldChange,
                kind: "substitution-new",
              });

              for (const seg of [...segments].reverse()) {
                if (seg.isAddition) {
                  tr.delete(seg.from, seg.to);
                } else {
                  tr.addMark(
                    seg.from,
                    seg.to,
                    view.state.schema.marks.criticChange.create(oldChange),
                  );
                }
              }

              const insertPos = tr.mapping.map(to, -1);
              tr.insert(
                insertPos,
                view.state.schema.text(text, [
                  ...getSuggestionFormattingMarks(currentEditor),
                  newMark,
                ]),
              );
              tr.setSelection(
                TextSelection.create(tr.doc, insertPos + text.length),
              );
            } else {
              for (const seg of [...segments].reverse()) {
                tr.delete(seg.from, seg.to);
              }
              const insertPos = tr.mapping.map(from, -1);
              const existingMark = getReusableSuggestionInputMark(
                currentEditor,
                insertPos,
              );
              const mark =
                existingMark ??
                view.state.schema.marks.criticChange.create(
                  createCriticChange("addition", undefined, {
                    existingChanges: getDocumentCriticChanges(currentEditor),
                  }),
                );
              tr.insert(
                insertPos,
                view.state.schema.text(text, [
                  ...getSuggestionFormattingMarks(currentEditor),
                  mark,
                ]),
              );
              tr.setSelection(
                TextSelection.create(tr.doc, insertPos + text.length),
              );
            }
          } else {
            const existingMark = getReusableSuggestionInputMark(
              currentEditor,
              from,
            );
            const mark =
              existingMark ??
              view.state.schema.marks.criticChange.create(
                createCriticChange("addition", undefined, {
                  existingChanges: getDocumentCriticChanges(currentEditor),
                }),
              );
            tr.insert(
              from,
              view.state.schema.text(text, [
                ...getSuggestionFormattingMarks(currentEditor),
                mark,
              ]),
            );
            tr.setSelection(TextSelection.create(tr.doc, from + text.length));
          }

          view.dispatch(tr.scrollIntoView());
          return true;
        },
        handleKeyDown: (view, event) => {
          if (interactionModeRef.current !== "suggesting") return false;

          if (event.key === "Enter" && event.shiftKey) {
            event.preventDefault();
            const currentEditor = editorRef.current;
            if (!currentEditor) return true;

            const { selection, schema } = view.state;
            const mark =
              getReusableSuggestionInputMark(currentEditor, selection.from) ??
              schema.marks.criticChange.create(
                createCriticChange("addition", undefined, {
                  existingChanges: getDocumentCriticChanges(currentEditor),
                }),
              );
            const tr = view.state.tr.replaceSelectionWith(
              schema.nodes.hardBreak.create(null, null, [
                ...getSuggestionFormattingMarks(currentEditor),
                mark,
              ]),
              false,
            );
            tr.ensureMarks(getSuggestionFormattingMarks(currentEditor));
            view.dispatch(tr.scrollIntoView());
            return true;
          }

          if (event.key === "Enter") {
            event.preventDefault();

            const currentEditor = editorRef.current;
            if (!currentEditor) return true;

            const { selection } = view.state;
            if (!selection.empty) return true;

            if (!selection.$from.parent.isTextblock) return true;
            const formattingMarks = getSuggestionFormattingMarks(currentEditor);
            const change = createCriticChange("addition", undefined, {
              existingChanges: getDocumentCriticChanges(currentEditor),
            });
            const mark = view.state.schema.marks.criticChange.create(change);

            // Code uses a literal newline; other blocks use the editor's native
            // split/lift commands so lists, task items, and headings keep their semantics.
            if (selection.$from.parent.type.spec.code) {
              const tr = view.state.tr.insertText("\n", selection.from);
              tr.addMark(selection.from, selection.from + 1, mark);
              tr.ensureMarks(formattingMarks);
              view.dispatch(tr.scrollIntoView());
              return true;
            }

            currentEditor
              .chain()
              .command(({ tr }) => {
                const $caret = tr.selection.$from;
                if (
                  $caret.parent.textContent === SUGGESTED_PARAGRAPH_SENTINEL
                ) {
                  // A new suggested paragraph is visually empty. Removing its
                  // own marker lets native Enter exit empty list items normally.
                  tr.delete($caret.start(), $caret.end());
                }
                return true;
              })
              .first(({ commands }) => [
                () => commands.splitListItem("taskItem", { checked: false }),
                () => commands.splitListItem("listItem"),
                () => commands.liftListItem("taskItem"),
                () => commands.liftListItem("listItem"),
                () => commands.createParagraphNear(),
                () => commands.liftEmptyBlock(),
                () => commands.splitBlock(),
              ])
              .command(({ tr }) => {
                if (!tr.docChanged) return false;
                const insertPos = tr.selection.from;
                tr.insert(
                  insertPos,
                  view.state.schema.text(SUGGESTED_PARAGRAPH_SENTINEL, [
                    ...formattingMarks,
                    mark,
                  ]),
                );
                tr.setSelection(
                  TextSelection.create(
                    tr.doc,
                    insertPos + SUGGESTED_PARAGRAPH_SENTINEL.length,
                  ),
                );
                tr.ensureMarks(formattingMarks);
                return true;
              })
              .scrollIntoView()
              .run();
            return true;
          }

          // Handle Cut (Ctrl+X / Cmd+X)
          if (
            (event.metaKey || event.ctrlKey) &&
            event.key.toLowerCase() === "x"
          ) {
            const { selection } = view.state;
            if (selection.empty) return false;

            const currentEditor = editorRef.current;
            if (!currentEditor) return false;

            event.preventDefault();
            const from = selection.from;
            const to = selection.to;
            const selectedText = view.state.doc.textBetween(from, to);
            void navigator.clipboard.writeText(selectedText);

            const criticMarkType = view.state.schema.marks.criticChange;
            const isAdditionKind = (m: ProseMirrorMark) =>
              m.type === criticMarkType &&
              (m.attrs.kind === "addition" ||
                m.attrs.kind === "substitution-new");

            type Segment = {
              from: number;
              to: number;
              isAddition: boolean;
            };
            const segments: Segment[] = [];
            view.state.doc.nodesBetween(from, to, (node, pos) => {
              if (!node.isText) return;
              const segFrom = Math.max(pos, from);
              const segTo = Math.min(pos + node.nodeSize, to);
              if (segFrom >= segTo) return;
              const isAdd = node.marks.some(isAdditionKind);
              const prev = segments[segments.length - 1];
              if (prev && prev.isAddition === isAdd && prev.to === segFrom) {
                prev.to = segTo;
              } else {
                segments.push({
                  from: segFrom,
                  to: segTo,
                  isAddition: isAdd,
                });
              }
            });

            const tr = view.state.tr;
            for (const seg of [...segments].reverse()) {
              if (seg.isAddition) {
                tr.delete(seg.from, seg.to);
              } else {
                const deletionMark =
                  getReusableSuggestionDeletionMark(
                    currentEditor,
                    seg.from,
                    seg.to,
                  ) ??
                  view.state.schema.marks.criticChange.create(
                    createCriticChange("deletion", undefined, {
                      existingChanges: getDocumentCriticChanges(currentEditor),
                    }),
                  );
                tr.addMark(seg.from, seg.to, deletionMark);
              }
            }
            view.dispatch(tr.scrollIntoView());
            return true;
          }

          if (event.key !== "Backspace" && event.key !== "Delete") return false;

          const currentEditor = editorRef.current;
          if (!currentEditor) return false;

          const { selection } = view.state;
          if (
            event.key === "Backspace" &&
            selection.empty &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey
          ) {
            const $caret = selection.$from;
            const prefix = $caret.parent.textBetween(0, $caret.parentOffset);
            const firstNode = $caret.parent.firstChild;
            const hasParagraphMarker =
              firstNode?.isText &&
              firstNode.text?.startsWith(SUGGESTED_PARAGRAPH_SENTINEL) &&
              firstNode.marks.some(
                (mark) =>
                  mark.type.name === "criticChange" &&
                  mark.attrs.kind === "addition",
              );
            if (
              prefix === "" ||
              (hasParagraphMarker && prefix === SUGGESTED_PARAGRAPH_SENTINEL)
            ) {
              event.preventDefault();
              const formattingMarks =
                getSuggestionFormattingMarks(currentEditor);
              currentEditor
                .chain()
                .command(({ tr }) => {
                  if (hasParagraphMarker) {
                    tr.delete(
                      $caret.start(),
                      $caret.start() + SUGGESTED_PARAGRAPH_SENTINEL.length,
                    );
                  }
                  return true;
                })
                .joinBackward()
                .command(({ tr, commands }) => {
                  const $joined = tr.selection.$from;
                  const container = $joined.depth > 0 ? $joined.node(-1) : null;
                  if (
                    $joined.depth > 0 &&
                    $joined.parentOffset === 0 &&
                    $joined.index(-1) > 0 &&
                    (container?.type.name === "listItem" ||
                      container?.type.name === "taskItem")
                  ) {
                    // Joining item wrappers can leave adjacent paragraphs.
                    // Complete the line join in the same Backspace transaction.
                    return commands.joinBackward();
                  }
                  return true;
                })
                .command(({ tr }) => {
                  tr.ensureMarks(formattingMarks);
                  return true;
                })
                .scrollIntoView()
                .run();
              return true;
            }
          }

          let from = selection.from;
          let to = selection.to;

          if (selection.empty) {
            const $pos = view.state.doc.resolve(selection.from);
            const blockStart = $pos.start($pos.depth);
            const blockEnd = $pos.end($pos.depth);

            if (event.key === "Backspace") {
              if (event.ctrlKey || event.altKey) {
                const textBefore = view.state.doc.textBetween(
                  blockStart,
                  selection.from,
                );
                const match = textBefore.match(/\S+\s*$/);
                from = match
                  ? selection.from - match[0].length
                  : Math.max(blockStart, selection.from - 1);
              } else {
                from = Math.max(blockStart, selection.from - 1);
              }
            } else {
              if (event.ctrlKey || event.altKey) {
                const textAfter = view.state.doc.textBetween(
                  selection.to,
                  blockEnd,
                );
                const match = textAfter.match(/^\s*\S+/);
                to = match
                  ? selection.to + match[0].length
                  : Math.min(blockEnd, selection.to + 1);
              } else {
                to = Math.min(blockEnd, selection.to + 1);
              }
            }
          }

          if (from === to) {
            event.preventDefault();
            return true;
          }

          event.preventDefault();

          const criticMarkType = view.state.schema.marks.criticChange;
          const isAdditionKind = (m: ProseMirrorMark) =>
            m.type === criticMarkType &&
            (m.attrs.kind === "addition" ||
              m.attrs.kind === "substitution-new");

          // Collect segments, including inline line breaks, so Backspace can
          // remove a new break or suggest deleting an existing one.
          type Segment = {
            from: number;
            to: number;
            isAddition: boolean;
          };
          const segments: Segment[] = [];
          view.state.doc.nodesBetween(from, to, (node, pos) => {
            if (!node.isText && node.type.name !== "hardBreak") return;
            const segFrom = Math.max(pos, from);
            const segTo = Math.min(pos + node.nodeSize, to);
            if (segFrom >= segTo) return;
            const isAdd = node.marks.some(isAdditionKind);
            const prev = segments[segments.length - 1];
            if (prev && prev.isAddition === isAdd && prev.to === segFrom) {
              prev.to = segTo;
            } else {
              segments.push({ from: segFrom, to: segTo, isAddition: isAdd });
            }
          });

          const tr = view.state.tr;

          // Process right-to-left so earlier positions stay valid.
          for (const seg of [...segments].reverse()) {
            if (seg.isAddition) {
              tr.delete(seg.from, seg.to);
            } else {
              const deletionMark =
                getReusableSuggestionDeletionMark(
                  currentEditor,
                  seg.from,
                  seg.to,
                ) ??
                view.state.schema.marks.criticChange.create(
                  createCriticChange("deletion", undefined, {
                    existingChanges: getDocumentCriticChanges(currentEditor),
                  }),
                );
              tr.addMark(seg.from, seg.to, deletionMark);
            }
          }

          const basePos = event.key === "Backspace" ? from : to;
          const mappedPos = tr.mapping.map(basePos, -1);
          tr.setSelection(TextSelection.create(tr.doc, mappedPos));
          tr.scrollIntoView();

          view.dispatch(tr);
          return true;
        },
      },
      onUpdate: ({ editor: currentEditor }) => {
        if (suppressNextMarkdownUpdateRef.current) {
          suppressNextMarkdownUpdateRef.current = false;
          return;
        }

        emitMarkdownChange(currentEditor.getJSON());
        refreshCriticChanges();
      },
    },
    [page.id],
  );

  editorRef.current = editor;
  selectedCommentIdRef.current = selectedCommentId;
  selectedChangeIdRef.current = selectedChangeId;

  useEffect(() => {
    editor?.setEditable(interactionMode !== "viewing", false);
  }, [editor, interactionMode]);

  const activeCommentIds =
    useEditorState({
      editor,
      selector: ({ editor: currentEditor }) =>
        getSelectionCommentIds(currentEditor),
      equalityFn: areCommentIdListsEqual,
    }) ?? [];
  const activeChangeIds =
    useEditorState({
      editor,
      selector: ({ editor: currentEditor }) =>
        getSelectionCriticChangeIds(currentEditor),
      equalityFn: areCommentIdListsEqual,
    }) ?? [];

  const { commentGroups, contentHeight, measureLayout } =
    useCommentAnchorLayout(editor, comments.size > 0);

  useEffect(() => {
    onEditorReady?.(editor);

    return () => {
      onEditorReady?.(null);
    };
  }, [editor, onEditorReady]);

  useEffect(() => {
    setSelectedCommentId((current) =>
      getPreferredCommentId(activeCommentIds, current),
    );
  }, [activeCommentIds]);

  useEffect(() => {
    setSelectedChangeId((current) =>
      getPreferredCriticChangeId(activeChangeIds, current),
    );
  }, [activeChangeIds]);

  useEffect(() => {
    if (!editor) return;

    frontmatterRef.current = parsedContent.frontmatter;
    endmatterRef.current = parsedContent.endmatter;
    commentsRef.current = parsedContent.comments;
    setComments(parsedContent.comments);
    setSelectedCommentId(null);
    setHoveredCommentId(null);
    setSelectedChangeId(null);
    setHoveredChangeId(null);
    setDraftSuggestion(null);
    setPendingFocusCommentId(null);

    const nextDoc = parsedContent.doc;
    if (JSON.stringify(editor.getJSON()) !== JSON.stringify(nextDoc)) {
      editor.commands.setContent(nextDoc, { emitUpdate: false });
    }

    refreshCriticChanges();
  }, [editor, parsedContent, refreshCriticChanges]);

  useEffect(() => {
    if (!editor || !selected || !focusRequestKey) return;
    if (lastFocusRequestKeyRef.current === focusRequestKey) return;
    lastFocusRequestKeyRef.current = focusRequestKey;

    requestAnimationFrame(() => {
      editor.chain().focus("end").run();
    });
  }, [editor, focusRequestKey, selected]);

  useEffect(() => {
    if (selectedCommentId && !comments.has(selectedCommentId)) {
      setSelectedCommentId(null);
    }

    if (hoveredCommentId && !comments.has(hoveredCommentId)) {
      setHoveredCommentId(null);
    }
    refreshCriticChanges();
  }, [comments, hoveredCommentId, refreshCriticChanges, selectedCommentId]);

  useEffect(() => {
    if (!editor) return;

    const effectiveHoveredCommentId = selectedCommentId
      ? hoveredCommentId
      : null;

    const currentHighlight = commentHighlightPluginKey.getState(editor.state);
    if (
      currentHighlight?.selectedCommentId === selectedCommentId &&
      currentHighlight.hoveredCommentId === effectiveHoveredCommentId
    ) {
      return;
    }

    editor.view.dispatch(
      editor.state.tr.setMeta(commentHighlightPluginKey, {
        selectedCommentId,
        hoveredCommentId: effectiveHoveredCommentId,
      }),
    );
  }, [editor, hoveredCommentId, selectedCommentId]);

  useEffect(() => {
    if (!editor) return;

    const effectiveHoveredChangeId = selectedChangeId ? hoveredChangeId : null;

    const currentHighlight = criticChangeHighlightPluginKey.getState(
      editor.state,
    );
    if (
      currentHighlight?.selectedChangeId === selectedChangeId &&
      currentHighlight.hoveredChangeId === effectiveHoveredChangeId
    ) {
      return;
    }

    editor.view.dispatch(
      editor.state.tr.setMeta(criticChangeHighlightPluginKey, {
        selectedChangeId,
        hoveredChangeId: effectiveHoveredChangeId,
      }),
    );
  }, [editor, hoveredChangeId, selectedChangeId]);

  useEffect(() => {
    if (!editor) return;

    const anchorElements = editor.view.dom.querySelectorAll<HTMLElement>(
      ".comment-anchor[data-comment-ids]",
    );
    const cleanupCallbacks: Array<() => void> = [];

    for (const anchor of anchorElements) {
      const commentIds = parseCommentIds(anchor.dataset.commentIds);
      if (commentIds.length === 0) continue;

      const handleMouseEnter = () => {
        const nextCommentId = getPreferredCommentId(
          commentIds,
          selectedCommentIdRef.current,
        );
        if (nextCommentId) {
          setHoveredCommentId(nextCommentId);
        }
      };

      const handleMouseLeave = () => {
        setHoveredCommentId((current) =>
          current && commentIds.includes(current) ? null : current,
        );
      };

      const handleClick = () => {
        const nextCommentId = getPreferredCommentId(
          commentIds,
          selectedCommentIdRef.current,
        );
        if (nextCommentId) {
          setSelectedCommentId(nextCommentId);
        }
      };

      anchor.addEventListener("mouseenter", handleMouseEnter);
      anchor.addEventListener("mouseleave", handleMouseLeave);
      anchor.addEventListener("click", handleClick);
      cleanupCallbacks.push(() => {
        anchor.removeEventListener("mouseenter", handleMouseEnter);
        anchor.removeEventListener("mouseleave", handleMouseLeave);
        anchor.removeEventListener("click", handleClick);
      });
    }

    return () => {
      for (const cleanup of cleanupCallbacks) {
        cleanup();
      }
    };
  }, [editor]);

  useEffect(() => {
    if (!editor) return;

    const changeElements = editor.view.dom.querySelectorAll<HTMLElement>(
      ".critic-change[data-critic-change-id]",
    );
    const cleanupCallbacks: Array<() => void> = [];

    for (const element of changeElements) {
      const changeId = element.dataset.criticChangeId;
      if (!changeId) continue;

      const handleMouseEnter = () => {
        setHoveredChangeId(changeId);
      };

      const handleMouseLeave = () => {
        setHoveredChangeId((current) =>
          current === changeId ? null : current,
        );
      };

      const handleClick = () => {
        setSelectedChangeId(changeId);
      };

      element.addEventListener("mouseenter", handleMouseEnter);
      element.addEventListener("mouseleave", handleMouseLeave);
      element.addEventListener("click", handleClick);
      cleanupCallbacks.push(() => {
        element.removeEventListener("mouseenter", handleMouseEnter);
        element.removeEventListener("mouseleave", handleMouseLeave);
        element.removeEventListener("click", handleClick);
      });
    }

    return () => {
      for (const cleanup of cleanupCallbacks) {
        cleanup();
      }
    };
  }, [editor]);

  useEffect(() => {
    const handleDocumentPointerDown = (event: PointerEvent) => {
      if (!selectedCommentIdRef.current && !selectedChangeIdRef.current) return;
      if (!shouldDismissCommentThread(event.target)) return;
      if (commentUploadCount && commentUploadCount.current > 0) return;

      setSelectedCommentId(null);
      setHoveredCommentId(null);
      setSelectedChangeId(null);
      setHoveredChangeId(null);
      setPendingFocusCommentId(null);
    };

    document.addEventListener("pointerdown", handleDocumentPointerDown, true);

    return () => {
      document.removeEventListener(
        "pointerdown",
        handleDocumentPointerDown,
        true,
      );
    };
  }, [commentUploadCount]);

  const handleAddComment = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.state.selection.empty) return;

    const existingIds = getSelectionCommentIds(currentEditor);
    const comment = createCriticComment(undefined, {
      existingComments: commentsRef.current.values(),
    });
    const nextComments = new Map(commentsRef.current);
    nextComments.set(comment.id, comment);
    commentsRef.current = nextComments;
    setComments(nextComments);
    setNewCommentDraftIds((current) =>
      current.includes(comment.id) ? current : [...current, comment.id],
    );

    suppressNextMarkdownUpdateRef.current = true;
    currentEditor
      .chain()
      .focus(undefined, { scrollIntoView: false })
      .setCommentRef({ commentIds: [...existingIds, comment.id] })
      .run();
    if (suppressNextMarkdownUpdateRef.current) {
      suppressNextMarkdownUpdateRef.current = false;
    }

    setSelectedCommentId(comment.id);
    setPendingFocusCommentId(comment.id);
    requestAnimationFrame(() => {
      measureLayout();
    });
  }, [measureLayout]);

  const handleSuggestDeletion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.state.selection.empty) return;

    const change = createCriticChange("deletion", undefined, {
      existingChanges: getDocumentCriticChanges(currentEditor),
    });

    currentEditor.chain().focus().setCriticChange(change).run();
    emitMarkdownChange(currentEditor.getJSON());
    refreshCriticChanges();
  }, [emitMarkdownChange, refreshCriticChanges]);

  const handleSuggestReplacement = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.state.selection.empty) return;

    const { from, to } = currentEditor.state.selection;
    setDraftSuggestion({
      type: "replacement",
      from,
      to,
      sourceText: currentEditor.state.doc.textBetween(from, to, "\n"),
      text: "",
    });
  }, []);

  const applyDraftSuggestion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || !draftSuggestion) return;

    const nextText = draftSuggestion.text;
    if (!nextText) {
      setDraftSuggestion(null);
      return;
    }

    if (draftSuggestion.type === "insertion") {
      const change = createCriticChange("addition", undefined, {
        existingChanges: getDocumentCriticChanges(currentEditor),
      });

      currentEditor
        .chain()
        .focus()
        .insertContentAt(draftSuggestion.from, {
          type: "text",
          text: nextText,
          marks: [
            {
              type: "criticChange",
              attrs: change,
            },
          ],
        })
        .run();
      setSelectedChangeId(change.changeId);
      setDraftSuggestion(null);
      emitMarkdownChange(currentEditor.getJSON());
      refreshCriticChanges();
      return;
    }

    const change = createCriticChange("substitution-old", undefined, {
      existingChanges: getDocumentCriticChanges(currentEditor),
    });
    const replacementChange: CriticChangeAttrs = {
      ...change,
      kind: "substitution-new",
    };

    currentEditor
      .chain()
      .focus()
      .setTextSelection({ from: draftSuggestion.from, to: draftSuggestion.to })
      .setCriticChange(change)
      .insertContentAt(draftSuggestion.to, {
        type: "text",
        text: nextText,
        marks: [
          {
            type: "criticChange",
            attrs: replacementChange,
          },
        ],
      })
      .run();
    setSelectedChangeId(change.changeId);
    setDraftSuggestion(null);
    emitMarkdownChange(currentEditor.getJSON());
    refreshCriticChanges();
  }, [draftSuggestion, emitMarkdownChange, refreshCriticChanges]);

  const handleSuggestInsertion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    const { from } = currentEditor.state.selection;
    const before = currentEditor.state.doc.textBetween(
      Math.max(1, from - 24),
      from,
      " ",
    );
    const after = currentEditor.state.doc.textBetween(
      from,
      Math.min(currentEditor.state.doc.content.size, from + 24),
      " ",
    );

    setDraftSuggestion({
      type: "insertion",
      from,
      to: from,
      sourceText: `${before}▮${after}`.trim(),
      text: "",
    });
  }, []);

  const updateComment = useCallback(
    (commentId: string, updater: (comment: CriticComment) => CriticComment) => {
      const existingComment = commentsRef.current.get(commentId);
      if (!existingComment) return;

      const nextComments = new Map(commentsRef.current);
      nextComments.set(commentId, updater(existingComment));
      commentsRef.current = nextComments;
      setComments(nextComments);
      setNewCommentDraftIds((current) =>
        current.filter((currentCommentId) => currentCommentId !== commentId),
      );
      emitMarkdownChange(undefined, nextComments);
    },
    [emitMarkdownChange],
  );

  const replyToComment = useCallback(
    (commentId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      const comment = createCriticComment(
        {
          parentCommentId: commentId,
        },
        {
          existingComments: commentsRef.current.values(),
        },
      );
      const rootId = getRootThreadIdForCommentId(
        commentId,
        commentsRef.current,
      );
      const isDocumentThread =
        rootId && commentsRef.current.get(rootId)?.scope === "document";
      if (!isDocumentThread) {
        suppressNextMarkdownUpdateRef.current = true;
        const nextAnchorCommentIds = addCommentIdsToAnchor(
          currentEditor,
          commentId,
          [comment.id],
        );
        if (suppressNextMarkdownUpdateRef.current) {
          suppressNextMarkdownUpdateRef.current = false;
        }
        if (!nextAnchorCommentIds) return;
      }

      const nextComments = new Map(commentsRef.current);
      nextComments.set(comment.id, comment);
      commentsRef.current = nextComments;
      setComments(nextComments);
      setSelectedCommentId(comment.id);
      setHoveredCommentId(null);
      setPendingFocusCommentId(comment.id);
      requestAnimationFrame(() => {
        measureLayout();
      });
    },
    [measureLayout],
  );

  const removeSuggestionComments = useCallback(
    (changeId: string, currentEditor: Editor) => {
      const directCommentIds = [...commentsRef.current.values()]
        .filter((comment) => comment.parentCommentId === changeId)
        .map((comment) => comment.id);
      const commentIdsToDelete = [
        ...directCommentIds,
        ...directCommentIds.flatMap((commentId) =>
          getCommentDescendantIds(commentId, commentsRef.current),
        ),
      ];

      if (commentIdsToDelete.length === 0) return commentsRef.current;

      const nextComments = new Map(commentsRef.current);
      for (const id of commentIdsToDelete) {
        nextComments.delete(id);
      }

      const chain = currentEditor.chain().focus();
      for (const id of commentIdsToDelete) {
        chain.removeCommentId(id);
      }
      chain.run();

      commentsRef.current = nextComments;
      setComments(nextComments);
      return nextComments;
    },
    [],
  );

  const acceptSuggestion = useCallback(
    (changeId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      currentEditor.chain().focus().acceptCriticChange(changeId).run();
      const nextComments = removeSuggestionComments(changeId, currentEditor);
      setSelectedChangeId((current) => (current === changeId ? null : current));
      setHoveredChangeId((current) => (current === changeId ? null : current));
      emitMarkdownChange(currentEditor.getJSON(), nextComments);
      refreshCriticChanges();
    },
    [emitMarkdownChange, refreshCriticChanges, removeSuggestionComments],
  );

  const rejectSuggestion = useCallback(
    (changeId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      currentEditor.chain().focus().rejectCriticChange(changeId).run();
      const nextComments = removeSuggestionComments(changeId, currentEditor);
      setSelectedChangeId((current) => (current === changeId ? null : current));
      setHoveredChangeId((current) => (current === changeId ? null : current));
      emitMarkdownChange(currentEditor.getJSON(), nextComments);
      refreshCriticChanges();
    },
    [emitMarkdownChange, refreshCriticChanges, removeSuggestionComments],
  );

  const replyToSuggestion = useCallback(
    (changeId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      const comment = createCriticComment(
        {
          parentCommentId: changeId,
        },
        {
          existingComments: commentsRef.current.values(),
        },
      );
      suppressNextMarkdownUpdateRef.current = true;
      const didAddCommentId = addCommentIdsToCriticChange(
        currentEditor,
        changeId,
        [comment.id],
      );
      if (suppressNextMarkdownUpdateRef.current) {
        suppressNextMarkdownUpdateRef.current = false;
      }
      if (!didAddCommentId) {
        return;
      }

      const nextComments = new Map(commentsRef.current);
      nextComments.set(comment.id, comment);
      commentsRef.current = nextComments;
      setComments(nextComments);
      setSelectedChangeId(changeId);
      setSelectedCommentId(comment.id);
      setHoveredCommentId(null);
      setPendingFocusCommentId(comment.id);
      refreshCriticChanges();
      requestAnimationFrame(() => {
        measureLayout();
      });
    },
    [measureLayout, refreshCriticChanges],
  );

  const deleteComment = useCallback(
    (commentId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      const removedComment = commentsRef.current.get(commentId);
      const descendantIds = getCommentDescendantIds(
        commentId,
        commentsRef.current,
      );
      const commentIdsToDelete = [commentId, ...descendantIds];
      const deletedIds = new Set(commentIdsToDelete);
      const nextComments = new Map(commentsRef.current);
      for (const id of commentIdsToDelete) {
        nextComments.delete(id);
      }
      commentsRef.current = nextComments;
      setComments(nextComments);

      const chain = currentEditor.chain();
      if (!removedComment?.parentCommentId || removedComment.content.trim())
        chain.focus();
      for (const id of commentIdsToDelete) {
        chain.removeCommentId(id);
      }
      chain.run();
      setSelectedCommentId((current) =>
        current && deletedIds.has(current) ? null : current,
      );
      setHoveredCommentId((current) =>
        current && deletedIds.has(current) ? null : current,
      );
      setPendingFocusCommentId((current) =>
        current && deletedIds.has(current) ? null : current,
      );
      setNewCommentDraftIds((current) =>
        current.filter((commentId) => !deletedIds.has(commentId)),
      );
      emitMarkdownChange(currentEditor.getJSON(), nextComments);
      requestAnimationFrame(() => {
        measureLayout();
      });
    },
    [emitMarkdownChange, measureLayout],
  );

  const selectComment = useCallback((commentId: string) => {
    setSelectedCommentId(commentId);
  }, []);

  const selectSuggestion = useCallback((changeId: string) => {
    setSelectedChangeId(changeId);
    setSelectedCommentId(null);
    const currentEditor = editorRef.current;
    const range = getCriticChangeRange(currentEditor, changeId);
    if (currentEditor && range) {
      revealMermaidSourceForPosition(currentEditor, range.from);
    }
  }, []);

  const focusComment = useCallback((commentId: string) => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    setSelectedCommentId(commentId);

    const range = findCommentRange(currentEditor, commentId);
    if (range) {
      revealMermaidSourceForPosition(currentEditor, range.from);
      currentEditor.view.dispatch(
        currentEditor.state.tr.setSelection(
          TextSelection.create(currentEditor.state.doc, range.from, range.to),
        ),
      );
      return;
    }

    if (!findCommentAnchorElement(currentEditor, commentId)) return;
  }, []);

  const focusSuggestion = useCallback((changeId: string) => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    setSelectedChangeId(changeId);
    setSelectedCommentId(null);

    const range = getCriticChangeRange(currentEditor, changeId);
    if (!range) return;

    revealMermaidSourceForPosition(currentEditor, range.from);
    currentEditor.view.dispatch(
      currentEditor.state.tr.setSelection(
        TextSelection.create(currentEditor.state.doc, range.from, range.to),
      ),
    );
  }, []);

  const hasReviewRail = comments.size > 0 || criticChanges.length > 0;
  const embeddedWorkspace =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("embed") === "1";
  const reviewRailIsFlow = layout === "embedded-demo" || embeddedWorkspace;
  const documentShellRef =
    useReviewLayoutShiftAnimation<HTMLDivElement>(hasReviewRail);
  const activeComments = activeCommentIds
    .map((commentId) => comments.get(commentId))
    .filter((comment): comment is CriticComment => Boolean(comment));
  const contentCardClass =
    "document-content-card rounded-[0.75rem] border border-[#E9E9E8] dark:border-slate-800 bg-white dark:bg-card shadow-[0_18px_44px_rgba(57,47,38,0.08)] dark:shadow-[0_18px_44px_rgba(0,0,0,0.35)]";
  const documentShellClass = cn(
    "document-page-shell",
    layout === "embedded-demo"
      ? "grid grid-cols-1 gap-3 p-4 min-[900px]:grid-cols-[minmax(0,min(100%,42rem))_minmax(13rem,16rem)] min-[900px]:items-start min-[900px]:justify-start"
      : "review-layout-grid",
    !hasReviewRail && "document-page-shell-no-comments",
    layout !== "embedded-demo" &&
      !hasReviewRail &&
      "review-layout-grid--centered",
  );
  const documentMainClass = cn(
    "document-page-main w-full min-w-0",
    layout === "embedded-demo"
      ? "max-w-none"
      : "review-layout-main max-w-[56rem]",
  );
  const contentInsetClass = cn(
    "document-content-inset",
    reviewRailIsFlow ? "pb-0" : "pb-24",
  );
  const hasDockedComments =
    activeComments.length > 0 && layout !== "embedded-demo";
  const dockEmbeddedRail = embeddedWorkspace && hasDockedComments;
  const { dockRef, height: dockHeight } = useCommentDock(
    hasDockedComments,
    selectedCommentId,
    dockEmbeddedRail ? documentShellRef : undefined,
  );
  const reviewRailClass = cn(
    "document-comment-rail",
    reviewRailIsFlow
      ? "block px-4 pb-4 min-[900px]:p-0"
      : "review-layout-rail hidden min-[1440px]:block",
    dockEmbeddedRail && "document-comment-rail--docked",
  );

  return (
    <div
      className="cursor-text bg-transparent"
      data-testid="page-card-rich-text"
    >
      {reviewRailIsFlow && hasReviewRail ? (
        <a
          data-testid="document-review-comments-link"
          href="#document-review-rail"
          className="mx-4 mb-1 inline-flex rounded-full border border-[#DFDFDC] bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 shadow-sm transition hover:bg-stone-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-300 dark:border-slate-700 dark:bg-card dark:text-slate-200 dark:hover:bg-slate-800 dark:focus-visible:ring-slate-600"
        >
          Jump to review comments
        </a>
      ) : null}
      <div
        ref={documentShellRef}
        data-testid="document-page-shell"
        className={documentShellClass}
      >
        <div className={documentMainClass}>
          <div
            className={contentInsetClass}
            style={
              dockHeight > 0 ? { paddingBottom: dockHeight + 24 } : undefined
            }
          >
            <div
              data-testid="document-content-card"
              className={cn(contentCardClass, "px-6 py-8 sm:px-14 sm:py-14")}
            >
              <EditorContextMenu
                editor={editor}
                backend={backend}
                resolveLinkUrl={resolveLinkUrl}
                onAddComment={
                  interactionMode === "viewing" ? undefined : handleAddComment
                }
                onSuggestDeletion={
                  interactionMode === "viewing"
                    ? undefined
                    : handleSuggestDeletion
                }
                onSuggestReplacement={
                  interactionMode === "viewing"
                    ? undefined
                    : handleSuggestReplacement
                }
                onSuggestInsertion={
                  interactionMode === "viewing"
                    ? undefined
                    : handleSuggestInsertion
                }
              >
                <div data-testid="rich-text-editor">
                  <EditorContent editor={editor} />
                </div>
              </EditorContextMenu>
            </div>
          </div>
        </div>
        <DocumentReviewRail
          commentEditorState={commentEditorState}
          className={reviewRailClass}
          layout={reviewRailIsFlow ? "flow" : "anchored"}
          testId="document-review-rail"
          commentGroups={commentGroups}
          comments={comments}
          suggestions={criticChanges}
          selectedCommentId={selectedCommentId}
          hoveredCommentId={hoveredCommentId}
          selectedChangeId={selectedChangeId}
          hoveredChangeId={hoveredChangeId}
          contentHeight={contentHeight}
          onDeleteComment={deleteComment}
          onUpdateComment={(commentId, nextContent) => {
            updateComment(commentId, (current) => ({
              ...current,
              content: nextContent,
            }));
          }}
          onReplyComment={replyToComment}
          onSelectComment={selectComment}
          onFocusComment={focusComment}
          onHoverComment={setHoveredCommentId}
          onAcceptSuggestion={acceptSuggestion}
          onRejectSuggestion={rejectSuggestion}
          onReplySuggestion={replyToSuggestion}
          onSelectSuggestion={selectSuggestion}
          onFocusSuggestion={focusSuggestion}
          onHoverSuggestion={setHoveredChangeId}
          pendingFocusCommentId={pendingFocusCommentId}
          newCommentDraftIds={newCommentDraftIds}
          onAutoFocusComment={(commentId) => {
            setPendingFocusCommentId((current) =>
              current === commentId ? null : current,
            );
          }}
          draftSuggestion={draftSuggestion}
          onDraftSuggestionTextChange={(text) => {
            setDraftSuggestion((current) =>
              current ? { ...current, text } : current,
            );
          }}
          onApplyDraftSuggestion={applyDraftSuggestion}
          onCancelDraftSuggestion={() => setDraftSuggestion(null)}
          editor={editor}
        />
      </div>
      {hasDockedComments && !reviewRailIsFlow ? (
        <div
          ref={dockRef}
          className="document-comment-dock"
          data-testid="document-comment-dock"
        >
          <CommentEditorList
            comments={activeComments}
            sharedState={commentEditorState}
            className="document-comment-dock-panel"
            testId="document-comment-fallback"
            selectedCommentId={selectedCommentId}
            hoveredCommentId={hoveredCommentId}
            onDeleteComment={deleteComment}
            onUpdateComment={(commentId, nextContent) => {
              updateComment(commentId, (current) => ({
                ...current,
                content: nextContent,
              }));
            }}
            onReplyComment={replyToComment}
            onSelectComment={selectComment}
            onHoverComment={setHoveredCommentId}
            pendingFocusCommentId={pendingFocusCommentId}
            newCommentDraftIds={newCommentDraftIds}
            onAutoFocusComment={(commentId) => {
              setPendingFocusCommentId((current) =>
                current === commentId ? null : current,
              );
            }}
          />
        </div>
      ) : null}
    </div>
  );
});

const CodeEditorSurface = memo(function CodeEditorSurface({
  markdown,
  hasCommentRailSpace,
  interactionMode,
  layout,
  onMarkdownChange,
  onNavigationReady,
}: CodeEditorSurfaceProps) {
  const documentShellClass = cn(
    "document-page-shell",
    layout === "embedded-demo"
      ? "grid grid-cols-1 gap-3 p-4 min-[900px]:grid-cols-[minmax(0,min(100%,42rem))_minmax(13rem,16rem)] min-[900px]:items-start min-[900px]:justify-start"
      : "review-layout-grid",
    !hasCommentRailSpace && "document-page-shell-no-comments",
    layout !== "embedded-demo" &&
      !hasCommentRailSpace &&
      "review-layout-grid--centered",
  );
  const documentMainClass = cn(
    "document-page-main w-full min-w-0",
    layout === "embedded-demo"
      ? "max-w-none"
      : "review-layout-main max-w-[56rem]",
  );
  const contentInsetClass = cn(
    "document-content-inset",
    layout === "embedded-demo" ? "pb-0" : "pb-24",
  );
  const reviewRailClass = cn(
    "document-comment-rail pointer-events-none invisible",
    layout === "embedded-demo"
      ? "block px-4 pb-4 min-[900px]:p-0"
      : "review-layout-rail hidden min-[1440px]:block",
  );
  const documentShellRef =
    useReviewLayoutShiftAnimation<HTMLDivElement>(hasCommentRailSpace);

  return (
    <div className="cursor-text bg-transparent" data-testid="page-card-code">
      <div
        ref={documentShellRef}
        data-testid="document-page-shell"
        className={documentShellClass}
      >
        <div className={documentMainClass}>
          <div className={contentInsetClass}>
            <div
              className="document-content-card min-h-[calc(70vh+4rem)] rounded-[0.75rem] border border-[#E9E9E8] dark:border-slate-800 bg-white dark:bg-card py-10 pr-6 pl-5 shadow-[0_18px_44px_rgba(57,47,38,0.08)] dark:shadow-[0_18px_44px_rgba(0,0,0,0.35)] sm:py-14 sm:pr-10 sm:pl-8"
              data-testid="document-content-card"
            >
              <MarkdownCodeEditor
                testId="markdown-code-editor"
                value={markdown}
                onChange={onMarkdownChange}
                onNavigationReady={onNavigationReady}
                readOnly={interactionMode === "viewing"}
                autoFocus
              />
            </div>
          </div>
        </div>
        {hasCommentRailSpace ? (
          <div
            data-testid="document-review-rail"
            className={reviewRailClass}
            aria-hidden="true"
          />
        ) : null}
      </div>
    </div>
  );
});

const PageCardEditorSurface = memo(function PageCardEditorSurface({
  page,
  activeDocumentPath,
  selected,
  layout,
  focusRequestKey,
  onSave,
  onSaveStateChange,
  onAutosaveDeadlineChange,
  editorViewMode,
  interactionMode,
  backend,
  onEditorReady,
  onCodeNavigationReady,
  onOutlineChange,
  onCommentRailPresenceChange,
  onDirtyStateChange,
  onLocalContentChange,
  onSaveControllerChange,
  saveBlocked = false,
  forceResetKey = null,
  initiallyDirty,
}: PageCardEditorSurfaceProps) {
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveSinceRef = useRef<number | null>(null);
  const inFlightSaveRef = useRef<Promise<ManualSaveResult> | null>(null);
  const saveQueueRef = useRef<SerializedSaveQueue | null>(null);
  const saveHandlerRef = useRef(onSave);
  saveHandlerRef.current = onSave;
  const pendingMarkdownRef = useRef(page.content);
  const recentMarkdownRef = useRef<Set<string>>(new Set());
  const previousEditorViewModeRef = useRef<EditorViewMode>(editorViewMode);
  const lastAcceptedMarkdownRef = useRef(page.content);
  const needsInitialSaveRef = useRef(initiallyDirty);
  const localDirtyRef = useRef(false);
  const forceResetKeyRef = useRef(forceResetKey);
  const [markdown, setMarkdown] = useState(page.content);
  const [richTextSourceMarkdown, setRichTextSourceMarkdown] = useState(
    page.content,
  );
  const [richTextSourceVersion, setRichTextSourceVersion] = useState(0);

  // Building the outline parses the whole document, so wait for a typing pause.
  const outlinePublishedRef = useRef(false);
  useEffect(() => {
    if (!onOutlineChange) return;
    const publish = () => {
      outlinePublishedRef.current = true;
      onOutlineChange(getDocumentOutline(markdown));
    };
    if (!outlinePublishedRef.current) {
      publish();
      return;
    }
    const timer = setTimeout(publish, OUTLINE_UPDATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [markdown, onOutlineChange]);

  if (!saveQueueRef.current) {
    saveQueueRef.current = createSerializedSaveQueue({
      save: (content) => saveHandlerRef.current(page.id, content),
    });
  }

  const reportDirtyState = useCallback(
    (isDirty: boolean) => {
      if (localDirtyRef.current === isDirty) return;
      localDirtyRef.current = isDirty;
      onDirtyStateChange?.(isDirty);
    },
    [onDirtyStateChange],
  );

  const acceptMarkdown = useCallback(
    (nextMarkdown: string) => {
      pendingMarkdownRef.current = nextMarkdown;
      lastAcceptedMarkdownRef.current = nextMarkdown;
      setMarkdown(nextMarkdown);
      setRichTextSourceMarkdown(nextMarkdown);
      setRichTextSourceVersion((current) => current + 1);
      reportDirtyState(false);
      onSaveStateChange("saved");
    },
    [onSaveStateChange, reportDirtyState],
  );

  const rememberRecentMarkdown = useCallback((nextMarkdown: string) => {
    recentMarkdownRef.current.add(nextMarkdown);
    if (recentMarkdownRef.current.size > 10) {
      const iterator = recentMarkdownRef.current.values();
      recentMarkdownRef.current.delete(iterator.next().value as string);
    }
  }, []);

  const performSave = useCallback(
    async (nextMarkdown: string): Promise<ManualSaveResult> => {
      if (saveBlocked) {
        onAutosaveDeadlineChange?.(null);
        onSaveStateChange(
          nextMarkdown === lastAcceptedMarkdownRef.current
            ? "saved"
            : "unsaved",
        );
        return { status: "blocked" };
      }

      rememberRecentMarkdown(nextMarkdown);
      onSaveStateChange("saving");

      try {
        const result = await saveQueueRef.current?.enqueue(nextMarkdown);
        if (
          !result ||
          result.status === "blocked" ||
          result.status === "superseded"
        ) {
          onSaveStateChange("unsaved");
          return { status: "blocked" };
        }
        if (result.status === "error") {
          throw result.error;
        }
        needsInitialSaveRef.current = false;
        lastAcceptedMarkdownRef.current = nextMarkdown;
        reportDirtyState(pendingMarkdownRef.current !== nextMarkdown);
        onSaveStateChange(
          pendingMarkdownRef.current === nextMarkdown
            ? "saved"
            : saveTimer.current
              ? "unsaved"
              : "saving",
        );
        return { status: "saved" };
      } catch (error) {
        console.error("Failed to save page:", error);
        onSaveStateChange("error");
        return { status: "error", error };
      }
    },
    [
      onAutosaveDeadlineChange,
      onSaveStateChange,
      rememberRecentMarkdown,
      reportDirtyState,
      saveBlocked,
    ],
  );

  const scheduleSave = useCallback(
    (nextMarkdown: string) => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }

      if (saveBlocked) {
        onAutosaveDeadlineChange?.(null);
        onSaveStateChange(
          nextMarkdown === lastAcceptedMarkdownRef.current
            ? "saved"
            : "unsaved",
        );
        return;
      }

      onSaveStateChange("unsaved");
      pendingSaveSinceRef.current ??= Date.now();
      const deadline = pendingSaveSinceRef.current + DOCUMENT_AUTOSAVE_DELAY_MS;
      onAutosaveDeadlineChange?.(deadline);
      saveTimer.current = setTimeout(
        () => {
          saveTimer.current = null;
          pendingSaveSinceRef.current = null;
          onAutosaveDeadlineChange?.(null);
          inFlightSaveRef.current = performSave(
            pendingMarkdownRef.current,
          ).finally(() => {
            inFlightSaveRef.current = null;
          });
          void inFlightSaveRef.current;
        },
        Math.max(0, deadline - Date.now()),
      );
    },
    [onAutosaveDeadlineChange, onSaveStateChange, performSave, saveBlocked],
  );

  const flushSave = useCallback(async (): Promise<ManualSaveResult> => {
    pendingSaveSinceRef.current = null;
    onAutosaveDeadlineChange?.(null);
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }

    const currentMarkdown = pendingMarkdownRef.current;

    if (
      currentMarkdown === lastAcceptedMarkdownRef.current &&
      !inFlightSaveRef.current &&
      !needsInitialSaveRef.current
    ) {
      onSaveStateChange("saved");
      return { status: "saved" };
    }

    if (inFlightSaveRef.current) {
      await inFlightSaveRef.current;
      if (
        pendingMarkdownRef.current === lastAcceptedMarkdownRef.current &&
        !needsInitialSaveRef.current
      ) {
        onSaveStateChange("saved");
        return { status: "saved" };
      }
    }

    return await performSave(pendingMarkdownRef.current);
  }, [onAutosaveDeadlineChange, onSaveStateChange, performSave]);

  const retrySave = useCallback(async (): Promise<ManualSaveResult> => {
    if (saveBlocked) return { status: "blocked" };

    const currentMarkdown = pendingMarkdownRef.current;
    if (
      currentMarkdown === lastAcceptedMarkdownRef.current &&
      !needsInitialSaveRef.current
    ) {
      onSaveStateChange("saved");
      return { status: "saved" };
    }

    onSaveStateChange("saving");
    const result = await saveQueueRef.current?.retryLatest(currentMarkdown);
    if (
      !result ||
      result.status === "blocked" ||
      result.status === "superseded"
    ) {
      onSaveStateChange("unsaved");
      return { status: "blocked" };
    }
    if (result.status === "error") {
      onSaveStateChange("error");
      return { status: "error", error: result.error };
    }

    needsInitialSaveRef.current = false;
    lastAcceptedMarkdownRef.current = currentMarkdown;
    reportDirtyState(pendingMarkdownRef.current !== currentMarkdown);
    onSaveStateChange(
      pendingMarkdownRef.current === currentMarkdown
        ? "saved"
        : saveTimer.current
          ? "unsaved"
          : "saving",
    );
    return { status: "saved" };
  }, [onSaveStateChange, reportDirtyState, saveBlocked]);

  useEffect(() => {
    onSaveControllerChange?.({ flushSave, retrySave });
    return () => onSaveControllerChange?.(null);
  }, [flushSave, onSaveControllerChange, retrySave]);

  const handleMarkdownChange = useCallback(
    (nextMarkdown: string) => {
      pendingMarkdownRef.current = nextMarkdown;
      setMarkdown(nextMarkdown);
      onLocalContentChange?.(nextMarkdown);
      reportDirtyState(
        needsInitialSaveRef.current ||
          nextMarkdown !== lastAcceptedMarkdownRef.current,
      );
      scheduleSave(nextMarkdown);
    },
    [onLocalContentChange, reportDirtyState, scheduleSave],
  );

  useEffect(() => {
    const forceResetChanged = forceResetKeyRef.current !== forceResetKey;
    forceResetKeyRef.current = forceResetKey;

    if (forceResetChanged) {
      saveQueueRef.current?.reset();
      needsInitialSaveRef.current = false;
      recentMarkdownRef.current.delete(page.content);
      acceptMarkdown(page.content);
      return;
    }

    if (recentMarkdownRef.current.has(page.content)) {
      recentMarkdownRef.current.delete(page.content);
      lastAcceptedMarkdownRef.current = page.content;
      pendingMarkdownRef.current = markdown;
      reportDirtyState(markdown !== page.content);
      return;
    }

    if (localDirtyRef.current && markdown !== page.content) {
      return;
    }

    if (markdown === page.content) {
      lastAcceptedMarkdownRef.current = page.content;
      pendingMarkdownRef.current = page.content;
      reportDirtyState(needsInitialSaveRef.current);
      return;
    }

    acceptMarkdown(page.content);
  }, [acceptMarkdown, forceResetKey, markdown, page.content, reportDirtyState]);

  useEffect(() => {
    saveQueueRef.current?.setPaused(saveBlocked);
    if (!saveBlocked || !saveTimer.current) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = null;
    onAutosaveDeadlineChange?.(null);
    onSaveStateChange(
      !needsInitialSaveRef.current &&
        pendingMarkdownRef.current === lastAcceptedMarkdownRef.current
        ? "saved"
        : "unsaved",
    );
  }, [onAutosaveDeadlineChange, onSaveStateChange, saveBlocked]);

  useEffect(() => {
    if (!initiallyDirty) return;
    needsInitialSaveRef.current = true;
    reportDirtyState(true);
    onSaveStateChange("unsaved");
  }, [initiallyDirty, onSaveStateChange, reportDirtyState]);

  useEffect(() => {
    const previousEditorViewMode = previousEditorViewModeRef.current;
    previousEditorViewModeRef.current = editorViewMode;

    if (previousEditorViewMode !== "code" || editorViewMode !== "rich-text") {
      return;
    }

    setRichTextSourceMarkdown(markdown);
    setRichTextSourceVersion((current) => current + 1);
  }, [editorViewMode, markdown]);

  useEffect(() => {
    return () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
      }
    };
  }, []);

  // The rich-text surface reports its own rail from editor state. Parsing the
  // Markdown again is needed only in code view.
  const hasCommentRailSpace = useMemo(
    () => editorViewMode === "code" && criticMarkdownHasReviewRail(markdown),
    [editorViewMode, markdown],
  );

  useEffect(() => {
    if (editorViewMode !== "code") return;
    onCommentRailPresenceChange?.(hasCommentRailSpace);
  }, [editorViewMode, hasCommentRailSpace, onCommentRailPresenceChange]);

  if (editorViewMode === "code") {
    return (
      <CodeEditorSurface
        markdown={markdown}
        hasCommentRailSpace={hasCommentRailSpace}
        interactionMode={interactionMode}
        layout={layout}
        onMarkdownChange={handleMarkdownChange}
        onNavigationReady={onCodeNavigationReady}
      />
    );
  }

  const effectiveRichTextSourceMarkdown =
    !localDirtyRef.current &&
    !recentMarkdownRef.current.has(page.content) &&
    markdown !== page.content
      ? page.content
      : richTextSourceMarkdown;

  return (
    <RichTextEditorSurface
      key={`${page.id}:${richTextSourceVersion}:${effectiveRichTextSourceMarkdown}`}
      page={page}
      activeDocumentPath={activeDocumentPath}
      selected={selected}
      layout={layout}
      focusRequestKey={focusRequestKey}
      sourceMarkdown={effectiveRichTextSourceMarkdown}
      onMarkdownChange={handleMarkdownChange}
      interactionMode={interactionMode}
      onCommentRailPresenceChange={onCommentRailPresenceChange}
      backend={backend}
      onEditorReady={onEditorReady}
    />
  );
});

export function PageCard({
  page,
  activeDocumentPath = null,
  selected = false,
  layout = "default",
  focusRequestKey = null,
  onSave,
  onSaveStateChange,
  onAutosaveDeadlineChange,
  editorViewMode = "rich-text",
  interactionMode = "editing",
  backend,
  onEditorReady,
  onCodeNavigationReady,
  onOutlineChange,
  onCommentRailPresenceChange,
  onDirtyStateChange,
  onLocalContentChange,
  onSaveControllerChange,
  saveBlocked,
  forceResetKey,
  initiallyDirty = false,
}: PageCardProps) {
  const commentUploadCount = useRef(0);
  const [saveState, setSaveState] = useState<DocumentSaveState>("saved");

  useEffect(() => {
    onSaveStateChange?.(saveState);
  }, [onSaveStateChange, saveState]);

  return (
    <CommentAssetContext.Provider value={backend}>
      <CommentUploadContext.Provider value={commentUploadCount}>
        <div className="w-full">
          <PageCardEditorSurface
            page={page}
            activeDocumentPath={activeDocumentPath}
            selected={selected}
            layout={layout}
            focusRequestKey={focusRequestKey}
            onSave={onSave}
            onSaveStateChange={setSaveState}
            onAutosaveDeadlineChange={onAutosaveDeadlineChange}
            editorViewMode={editorViewMode}
            interactionMode={interactionMode}
            backend={backend}
            onEditorReady={onEditorReady}
            onCodeNavigationReady={onCodeNavigationReady}
            onOutlineChange={onOutlineChange}
            onCommentRailPresenceChange={onCommentRailPresenceChange}
            onDirtyStateChange={onDirtyStateChange}
            onLocalContentChange={onLocalContentChange}
            onSaveControllerChange={onSaveControllerChange}
            saveBlocked={saveBlocked}
            forceResetKey={forceResetKey}
            initiallyDirty={initiallyDirty}
          />
        </div>
      </CommentUploadContext.Provider>
    </CommentAssetContext.Provider>
  );
}
