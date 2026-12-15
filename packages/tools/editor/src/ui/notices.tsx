import { Toast } from "@base-ui/react/toast";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";

import { IconButton } from "./button";
import { Icon } from "./icon";
import { Badge } from "./list";
import { DEFAULT_NOTICE_LABELS, parseNoticeError, type NoticeLabels } from "./noticeSummary";
import { shared } from "./shared";
import { color, font, motion, radius, size, space } from "./tokens.stylex";

const styles = stylex.create({
  viewport: {
    position: "fixed",
    insetInlineEnd: 16,
    bottom: 16,
    zIndex: 20,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    gap: space.l,
    width: "min(460px, calc(100vw - 32px))",
    maxWidth: "calc(100vw - 32px)",
    maxHeight: "calc(100vh - 32px)",
    overflowY: "auto",
    overflowX: "hidden",
    pointerEvents: "none",
  },
  notice: {
    flexShrink: 0,
    pointerEvents: "auto",
    display: "flex",
    alignItems: "flex-start",
    gap: space.l,
    width: "min(360px, 100%)",
    maxWidth: "min(460px, calc(100vw - 32px))",
    maxHeight: "calc(100vh - 32px)",
    padding: space.xl,
    transitionDuration: motion.normal,
    transform: {
      default: "translateX(var(--toast-swipe-movement-x))",
      "[data-starting-style]": "translateY(8px)",
      "[data-ending-style]": "translateX(24px)",
    },
    opacity: {
      default: 1,
      "[data-limited]": 0,
      "[data-starting-style]": 0,
      "[data-ending-style]": 0,
    },
  },
  noticeDetailed: {
    width: "100%",
  },
  icon: { flexShrink: 0, marginTop: 1, color: color.error },
  done: { color: color.success },
  warning: { color: color.warning },
  text: { flexGrow: 1, minWidth: 0, overflowWrap: "anywhere" },
  titleRow: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
  },
  title: { fontWeight: font.strong, minWidth: 0 },
  summary: {
    marginTop: space.xs,
    display: "-webkit-box",
    WebkitLineClamp: 2,
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
    maxHeight: 40,
    overflowWrap: "anywhere",
    wordBreak: "break-word",
    userSelect: "text",
    cursor: "text",
  },
  hint: {
    marginTop: space.xs,
    fontSize: size.small,
    color: color.inkSecondary,
    overflowWrap: "anywhere",
    wordBreak: "break-word",
    userSelect: "text",
    cursor: "text",
  },
  detailsBox: {
    marginTop: space.m,
    padding: space.m,
    maxHeight: "min(260px, 40vh)",
    overflowY: "auto",
    overflowX: "hidden",
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.frame,
    fontSize: size.small,
    lineHeight: 1.45,
    overflowWrap: "anywhere",
    wordBreak: "break-word",
    userSelect: "text",
    cursor: "text",
  },
  group: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    marginBottom: space.s,
  },
  groupLast: {
    marginBottom: 0,
  },
  groupLabel: {
    fontWeight: font.strong,
    color: color.ink,
    overflowWrap: "anywhere",
    wordBreak: "break-word",
  },
  detailLine: {
    color: color.muted,
    fontFamily: font.code,
    fontSize: size.small,
    overflowWrap: "anywhere",
    wordBreak: "break-word",
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.s,
    marginTop: space.m,
  },
  action: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    height: 22,
    paddingInline: space.l,
    borderRadius: radius.control,
    backgroundColor: { default: color.field, ":hover": color.pressed, ":active": color.pressed },
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
    cursor: "default",
    userSelect: "none",
    whiteSpace: "nowrap",
  },
});

export type Notices = ReturnType<typeof Toast.createToastManager>;
export {
  DEFAULT_NOTICE_LABELS,
  parseNoticeError,
  type NoticeActionLabels,
  type NoticeDetailGroup,
  type NoticeDetailItem,
  type NoticeLabels,
  type NoticeSummaryLabels,
  type ParsedNotice,
} from "./noticeSummary";

/**
 * What did not work, said in the corner for a few seconds. `add({ title, description })` works from anywhere; the type
 * `done` is for what did.
 */
export const createNotices = (): Notices => Toast.createToastManager();

function NoticeItem({
  toast,
  expanded,
  labels,
  onOpenConsole,
  onToggleExpand,
}: {
  readonly toast: ReturnType<typeof Toast.useToastManager>["toasts"][number];
  readonly expanded: boolean;
  readonly labels: NoticeLabels;
  readonly onOpenConsole?: (() => void) | undefined;
  readonly onToggleExpand: (id: string, next: boolean) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    };
  }, []);

  const rawDescription = typeof toast.description === "string" ? toast.description : null;
  const parsed = useMemo(
    () => (rawDescription !== null ? parseNoticeError(rawDescription, labels) : null),
    [rawDescription, labels],
  );
  const hasDetails = parsed?.hasDetails ?? false;
  const showConsole =
    onOpenConsole !== undefined && toast.type !== "done" && (hasDetails || toast.type === "error");
  const hasAnyActions = toast.actionProps?.children !== undefined || hasDetails || showConsole;

  const toggleExpanded = () => {
    onToggleExpand(toast.id, !expanded);
  };

  const handleCopy = (event: MouseEvent<HTMLButtonElement>) => {
    if (!parsed?.copyText) return;
    const clipboard = event.currentTarget.ownerDocument.defaultView?.navigator.clipboard;
    if (!clipboard?.writeText) return;
    void clipboard.writeText(parsed.copyText).then(
      () => {
        if (!mountedRef.current) return;
        if (copyTimer.current !== null) clearTimeout(copyTimer.current);
        setCopied(true);
        copyTimer.current = setTimeout(() => {
          copyTimer.current = null;
          if (mountedRef.current) setCopied(false);
        }, 1500);
      },
      () => {},
    );
  };

  const badgeTone = toast.type === "warning" ? "warning" : "error";

  return (
    <Toast.Root
      toast={toast}
      swipeDirection="right"
      data-notice-root=""
      data-notice-expanded={expanded ? "true" : "false"}
      {...stylex.props(shared.popup, styles.notice, hasDetails && styles.noticeDetailed)}
    >
      <Icon
        name={toast.type === "done" ? "check" : "problem"}
        style={[
          styles.icon,
          toast.type === "done" && styles.done,
          toast.type === "warning" && styles.warning,
        ]}
      />
      <div {...stylex.props(styles.text)}>
        <div {...stylex.props(styles.titleRow)}>
          <Toast.Title {...stylex.props(styles.title)} />
          {parsed !== null && parsed.badgeCount > 1 && (
            <Badge tone={badgeTone}>{parsed.badgeCount}</Badge>
          )}
        </div>
        {rawDescription !== null ? (
          parsed && parsed.summary.length > 0 ? (
            <>
              <Toast.Description
                data-selectable="true"
                data-base-ui-swipe-ignore=""
                {...stylex.props(shared.muted, styles.summary)}
              >
                {parsed.summary}
              </Toast.Description>
              {parsed.hint !== null && (
                <div
                  data-selectable="true"
                  data-base-ui-swipe-ignore=""
                  {...stylex.props(styles.hint)}
                >
                  {parsed.hint}
                </div>
              )}
            </>
          ) : null
        ) : (
          <Toast.Description
            data-base-ui-swipe-ignore=""
            {...stylex.props(shared.muted, styles.summary)}
          />
        )}
        {expanded && parsed !== null && parsed.groups.length > 0 && (
          <div
            data-notice-details=""
            data-selectable="true"
            data-base-ui-swipe-ignore=""
            {...stylex.props(styles.detailsBox)}
          >
            {parsed.groups.map((group, index) => (
              <div
                key={group.key}
                {...stylex.props(
                  styles.group,
                  index === parsed.groups.length - 1 && styles.groupLast,
                )}
              >
                {group.label !== null && (
                  <div {...stylex.props(styles.groupLabel)}>{group.label}</div>
                )}
                {group.items.map((item) => (
                  <div key={item.key} {...stylex.props(styles.detailLine)}>
                    {item.repeatCount > 1 ? `${item.text} (x${item.repeatCount})` : item.text}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
        {hasAnyActions && (
          <div {...stylex.props(styles.actions)}>
            {hasDetails && (
              <button
                type="button"
                aria-expanded={expanded}
                data-notice-toggle=""
                onClick={toggleExpanded}
                {...stylex.props(shared.focus, styles.action)}
              >
                {expanded ? labels.collapse : labels.details}
              </button>
            )}
            {hasDetails && (
              <button
                type="button"
                data-notice-copy=""
                onClick={handleCopy}
                {...stylex.props(shared.focus, styles.action)}
              >
                <Icon name={copied ? "check" : "copy"} size={12} />
                <span>{copied ? labels.copied : labels.copy}</span>
              </button>
            )}
            {showConsole && (
              <button
                type="button"
                data-notice-console=""
                onClick={() => onOpenConsole?.()}
                {...stylex.props(shared.focus, styles.action)}
              >
                {labels.console}
              </button>
            )}
            {toast.actionProps?.children !== undefined && (
              <Toast.Action {...stylex.props(shared.focus, styles.action)} />
            )}
          </div>
        )}
      </div>
      <Toast.Close render={<IconButton icon="close" label={labels.close} small />} />
    </Toast.Root>
  );
}

function List({
  labels,
  onOpenConsole,
}: {
  readonly labels: NoticeLabels;
  readonly onOpenConsole?: (() => void) | undefined;
}) {
  const manager = Toast.useToastManager();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const handleToggleExpand = (id: string, next: boolean) => {
    if (expandedId !== null && expandedId !== id) {
      manager.update?.(expandedId, { timeout: 6000 });
    }
    setExpandedId(next ? id : null);
    manager.update?.(id, { timeout: next ? 0 : 6000 });
  };
  return manager.toasts.map((toast) => (
    <NoticeItem
      key={toast.id}
      toast={toast}
      expanded={expandedId === toast.id}
      labels={labels}
      onOpenConsole={onOpenConsole}
      onToggleExpand={handleToggleExpand}
    />
  ));
}

export function NoticeList({
  notices,
  label,
  closeLabel,
  labels,
  onOpenConsole,
}: {
  readonly notices: Notices;
  readonly label: string;
  readonly closeLabel: string;
  readonly labels?: Partial<NoticeLabels>;
  readonly onOpenConsole?: (() => void) | undefined;
}) {
  const resolvedLabels: NoticeLabels = {
    ...DEFAULT_NOTICE_LABELS,
    ...labels,
    close: labels?.close ?? closeLabel,
  };
  return (
    <Toast.Provider toastManager={notices} timeout={6000}>
      <Toast.Portal>
        <Toast.Viewport aria-label={label} {...stylex.props(styles.viewport)}>
          <List labels={resolvedLabels} onOpenConsole={onOpenConsole} />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}
