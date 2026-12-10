import {
  ATTACHMENT_PREVIEW,
  COMPOSER,
  FILE_PREVIEW_SELECTOR,
  SEND,
  TASK_MODE_LABEL_RE,
  elementPrimaryLabel,
  enqueueModeMenuTask,
  findModeMenu,
  findModeSwitchButton,
  isActiveToggleElement,
  isElementDisabled,
  isInsideHudOrSidebar,
  isMenuItemChecked,
  isModeMenuClosed,
  isVisibleElement,
  normalizeWs,
  openModeMenuSafely,
  sleep,
  thinkingOptionLabel,
  waitUntil,
} from "./dom.mjs";

export function pasteIntoComposer(editor, text) {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  const event = new ClipboardEvent("paste", {
    clipboardData: data,
    bubbles: true,
    cancelable: true,
  });
  try {
    const carried = event.clipboardData && event.clipboardData.getData("text/plain");
    if (carried !== text) {
      Object.defineProperty(event, "clipboardData", { value: data, configurable: true });
    }
  } catch {
    /* 覆盖失败就直接发，交给下面的等待逻辑判失败 */
  }
  editor.focus();
  editor.dispatchEvent(event);
}

export function composerScope(editor) {
  return editor?.closest?.("input-area-v2, input-container, form") || document;
}

export function hasAttachmentInScope(scope, beforeCount, filename) {
  if (!scope || typeof scope.querySelectorAll !== "function") return false;
  const previews = [...scope.querySelectorAll(ATTACHMENT_PREVIEW)];
  if (previews.length > beforeCount) return true;
  if (
    filename &&
    previews.some((el) =>
      (el.textContent || el.getAttribute?.("aria-label") || "").includes(filename),
    )
  ) {
    return true;
  }
  return false;
}

export async function waitForAttachment(scope, beforeCount, filename, attempts = 10, intervalMs = 25) {
  for (let i = 0; i < attempts; i += 1) {
    if (hasAttachmentInScope(scope, beforeCount, filename)) return true;
    await sleep(intervalMs);
  }
  return hasAttachmentInScope(scope, beforeCount, filename);
}

export async function attachTextAsFileToComposer(editor, filename, content) {
  if (!editor || typeof File !== "function" || typeof DataTransfer !== "function") {
    return { ok: false, error: "attachment_api_unavailable" };
  }
  const scope = composerScope(editor);
  const beforeCount = scope.querySelectorAll(ATTACHMENT_PREVIEW).length;
  let file;
  let data;
  try {
    file = new File([String(content ?? "")], filename, { type: "text/markdown" });
    data = new DataTransfer();
    if (data.items && typeof data.items.add === "function") {
      data.items.add(file);
    } else if (Array.isArray(data.files)) {
      data.files.push(file);
    } else {
      return { ok: false, error: "datatransfer_items_unavailable" };
    }
  } catch (error) {
    return { ok: false, error: error?.message ?? "file_create_failed" };
  }

  try {
    const pasteEvent = new ClipboardEvent("paste", {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    });
    try {
      const carriedFiles = pasteEvent.clipboardData?.files;
      if (!carriedFiles || carriedFiles.length === 0) {
        Object.defineProperty(pasteEvent, "clipboardData", { value: data, configurable: true });
      }
    } catch {
      /* 覆盖失败就直接派发 */
    }
    editor.focus();
    editor.dispatchEvent(pasteEvent);
    if (await waitForAttachment(scope, beforeCount, filename)) {
      return { ok: true, method: "paste", filename };
    }
  } catch {
    /* 忽略 paste 附件注入异常，继续尝试 input[type="file"] */
  }

  try {
    const fileInput =
      scope.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');
    if (fileInput) {
      try {
        fileInput.files = data.files;
      } catch {
        Object.defineProperty(fileInput, "files", { value: data.files, configurable: true });
      }
      const makeEvent = (type) =>
        typeof Event === "function"
          ? new Event(type, { bubbles: true })
          : { type, bubbles: true, target: fileInput };
      fileInput.dispatchEvent(makeEvent("input"));
      fileInput.dispatchEvent(makeEvent("change"));
      if (await waitForAttachment(scope, beforeCount, filename)) {
        return { ok: true, method: "file_input", filename };
      }
    }
  } catch {
    /* 忽略 file input 注入异常 */
  }

  return { ok: false, error: "attachment_not_supported" };
}

export function placeCaretAtEnd(editor) {
  try {
    const sel = window.getSelection?.();
    if (!sel || typeof document.createRange !== "function") return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* 忽略选区定位失败 */
  }
}

export function placeCaretAtLeadingBlankLine(editor, { appended = false, marker = "" } = {}) {
  try {
    editor.focus?.();
    const sel = window.getSelection?.();
    if (!sel || typeof document.createRange !== "function") return false;
    const range = document.createRange();
    let targetNode = null;
    let targetOffset = 0;

    const children = editor.children ? [...editor.children] : [];
    if (appended && marker && children.length >= 3) {
      for (let i = children.length - 1; i >= 2; i -= 1) {
        if ((children[i].textContent || "").trim().startsWith(marker)) {
          targetNode = children[i - 2];
          targetOffset = 0;
          break;
        }
      }
    }

    if (!targetNode) {
      const firstChild = editor.firstChild || children[0] || null;
      if (firstChild) {
        targetNode = firstChild;
        targetOffset = 0;
      } else {
        range.selectNodeContents(editor);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        if ("scrollTop" in editor) editor.scrollTop = 0;
        return true;
      }
    }

    if (typeof range.setStart === "function") {
      range.setStart(targetNode, targetOffset);
      range.collapse(true);
    } else {
      range.selectNodeContents(targetNode);
      range.collapse(true);
    }
    sel.removeAllRanges();
    sel.addRange(range);
    if (!appended && "scrollTop" in editor) editor.scrollTop = 0;
    return true;
  } catch {
    return false;
  }
}

export function isNodeInsideEditor(editor, node) {
  if (!editor || !node) return false;
  if (node === editor) return true;
  if (typeof editor.contains === "function") {
    try {
      return editor.contains(node);
    } catch {
      /* fallback to parent walk */
    }
  }
  let cur = node;
  while (cur) {
    if (cur === editor) return true;
    cur = cur.parentNode || cur.parentElement || null;
  }
  return false;
}

export function collectTextNodes(root, out = []) {
  if (!root) return out;
  const nodes = root.childNodes ? [...root.childNodes] : [];
  for (const child of nodes) {
    if (child.nodeType === 3) {
      out.push(child);
    } else {
      collectTextNodes(child, out);
    }
  }
  return out;
}

export function computeCharOffsetInBlock(block, targetNode, targetOffset) {
  if (!block || !targetNode) return 0;
  if (targetNode === block) {
    const childNodes = block.childNodes ? [...block.childNodes] : [];
    if (childNodes.length === 0) {
      return Math.max(0, Math.min(targetOffset || 0, (block.textContent || "").length));
    }
    let chars = 0;
    const limit = Math.max(0, Math.min(targetOffset || 0, childNodes.length));
    for (let i = 0; i < limit; i += 1) {
      chars += (childNodes[i].textContent || "").length;
    }
    return chars;
  }
  if (typeof document.createRange === "function") {
    try {
      const pre = document.createRange();
      if (typeof pre.setStart === "function" && typeof pre.setEnd === "function") {
        pre.setStart(block, 0);
        pre.setEnd(targetNode, targetOffset);
        if (typeof pre.toString === "function") {
          const text = pre.toString();
          if (typeof text === "string") return text.length;
        }
      }
    } catch {
      /* fallback to text node walk */
    }
  }
  const textNodes = collectTextNodes(block);
  let chars = 0;
  for (const tn of textNodes) {
    if (tn === targetNode) {
      return chars + Math.max(0, Math.min(targetOffset || 0, (tn.nodeValue || "").length));
    }
    chars += (tn.nodeValue || "").length;
  }
  return Math.max(0, targetOffset || 0);
}

export function captureComposerCaret(editor) {
  try {
    if (!editor) return null;
    const sel = window.getSelection?.();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!range || !isNodeInsideEditor(editor, range.startContainer)) return null;

    const children = editor.children ? [...editor.children] : [];
    let paragraphIndex = 0;
    let charOffset = 0;
    if (children.length > 0) {
      if (range.startContainer === editor) {
        paragraphIndex = Math.max(0, Math.min(range.startOffset || 0, children.length - 1));
        charOffset = 0;
      } else {
        let cur = range.startContainer;
        while (cur && cur.parentNode && cur.parentNode !== editor) {
          cur = cur.parentNode;
        }
        const idx = children.indexOf(cur);
        if (idx >= 0) {
          paragraphIndex = idx;
          charOffset = computeCharOffsetInBlock(
            children[idx],
            range.startContainer,
            range.startOffset,
          );
        }
      }
    } else {
      charOffset = Math.max(0, range.startOffset || 0);
    }

    const clonedRange = typeof range.cloneRange === "function" ? range.cloneRange() : range;
    return {
      paragraphIndex,
      charOffset,
      range: clonedRange,
      hasChildren: children.length > 0,
    };
  } catch {
    return null;
  }
}

export function createEndCaretSnapshot(editor) {
  const children = editor?.children ? [...editor.children] : [];
  if (children.length > 0) {
    const lastIdx = children.length - 1;
    const lastText = children[lastIdx].textContent || "";
    return {
      paragraphIndex: lastIdx,
      charOffset: lastText.length,
      range: null,
      hasChildren: true,
    };
  }
  const rawText = editor?.innerText || "";
  return {
    paragraphIndex: 0,
    charOffset: rawText.length,
    range: null,
    hasChildren: false,
  };
}

export function restoreComposerCaret(editor, caret) {
  try {
    if (!editor || !caret) return false;
    editor.focus?.();
    const sel = window.getSelection?.();
    if (!sel || typeof document.createRange !== "function") return false;
    const range = document.createRange();
    const children = editor.children ? [...editor.children] : [];

    if (children.length > 0) {
      const idx = Math.max(0, Math.min(caret.paragraphIndex || 0, children.length - 1));
      const block = children[idx];
      const targetOffset = Math.max(0, caret.charOffset || 0);

      if (targetOffset === 0) {
        if (typeof range.setStart === "function") {
          range.setStart(block, 0);
          range.collapse(true);
        } else {
          range.selectNodeContents(block);
          range.collapse(true);
        }
      } else {
        const textNodes = collectTextNodes(block);
        let remaining = targetOffset;
        let placed = false;
        for (const tn of textNodes) {
          const len = (tn.nodeValue ?? tn.textContent ?? "").length;
          if (remaining <= len) {
            if (typeof range.setStart === "function") {
              range.setStart(tn, remaining);
              range.collapse(true);
              placed = true;
            }
            break;
          }
          remaining -= len;
        }
        if (!placed) {
          range.selectNodeContents(block);
          range.collapse(false);
        }
      }
    } else {
      range.selectNodeContents(editor);
      range.collapse((caret.charOffset || 0) <= 0);
    }

    sel.removeAllRanges();
    sel.addRange(range);
    if ((caret.paragraphIndex || 0) === 0 && (caret.charOffset || 0) === 0 && "scrollTop" in editor) {
      editor.scrollTop = 0;
    }
    return true;
  } catch {
    return false;
  }
}

export function visibleComposer() {
  const editors = [...document.querySelectorAll(COMPOSER)].filter(isVisibleElement);
  return editors.length > 0 ? editors[editors.length - 1] : null;
}

export function composerDiagnostics() {
  const editors = [...document.querySelectorAll(COMPOSER)];
  const visible = editors.filter(isVisibleElement).length;
  return {
    editors: editors.length,
    visible,
    texts: editors.map((el) => (el.innerText || "").trim().length),
  };
}

export function findSendButton(editor) {
  const scope = editor.closest("input-area-v2, input-container, form") || document;
  return (
    scope.querySelector(SEND) ||
    [...scope.querySelectorAll("button")].find((item) =>
      /^(发送|Send)/i.test(item.getAttribute("aria-label") || ""),
    )
  );
}

export async function insertIntoComposer(
  text,
  {
    append = false,
    autoSend = false,
    matchExisting = false,
    sendDelayMs = 0,
    caretPosition = null,
    caretMarker = "",
    insertAtCursor = false,
    savedCaret = null,
  } = {},
) {
  const editor = visibleComposer();
  if (!editor) return { ok: false, error: "no_composer", detail: composerDiagnostics() };
  const existing = (editor.innerText || "").trim();
  const alreadyPresent = matchExisting && normalizeWs(existing) === normalizeWs(text);
  const appendingToNonEmpty = !alreadyPresent && (append || insertAtCursor) && Boolean(existing);
  let targetCaret = null;
  if (!alreadyPresent) {
    if (!append && !insertAtCursor && existing) {
      return { ok: false, error: "composer_not_empty", detail: composerDiagnostics() };
    }
    if (insertAtCursor) {
      targetCaret = savedCaret || captureComposerCaret(editor);
      if (targetCaret) {
        editor.focus();
        try {
          const sel = window.getSelection?.();
          if (sel && targetCaret.range && isNodeInsideEditor(editor, targetCaret.range.startContainer)) {
            sel.removeAllRanges();
            sel.addRange(targetCaret.range);
          } else {
            restoreComposerCaret(editor, targetCaret);
          }
        } catch {
          /* 忽略选区恢复异常，继续粘贴 */
        }
        pasteIntoComposer(editor, text);
      } else if (appendingToNonEmpty) {
        editor.focus();
        placeCaretAtEnd(editor);
        targetCaret = captureComposerCaret(editor) || createEndCaretSnapshot(editor);
        pasteIntoComposer(editor, text);
      } else {
        targetCaret = {
          paragraphIndex: 0,
          charOffset: 0,
          range: null,
          hasChildren: (editor.children?.length ?? 0) > 0,
        };
        pasteIntoComposer(editor, text);
      }
    } else if (appendingToNonEmpty) {
      editor.focus();
      placeCaretAtEnd(editor);
      pasteIntoComposer(editor, `\n${text}`);
    } else {
      pasteIntoComposer(editor, text);
    }
  }
  const applyCaretIfNeeded = () => {
    if (caretPosition === "restore-cursor" && targetCaret) {
      const snapshot = editor.innerText || "";
      restoreComposerCaret(editor, targetCaret);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (editor.isConnected && (editor.innerText || "") === snapshot) {
            restoreComposerCaret(editor, targetCaret);
          }
        });
      }
      return;
    }
    if (caretPosition !== "leading-blank") return;
    const snapshot = editor.innerText || "";
    placeCaretAtLeadingBlankLine(editor, {
      appended: appendingToNonEmpty,
      marker: caretMarker,
    });
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (editor.isConnected && (editor.innerText || "") === snapshot) {
          placeCaretAtLeadingBlankLine(editor, {
            appended: appendingToNonEmpty,
            marker: caretMarker,
          });
        }
      });
    }
  };
  if (!autoSend) {
    if (alreadyPresent) {
      applyCaretIfNeeded();
      return { ok: true };
    }
    const pastedAccepted = () => {
      const current = (editor.innerText || "").trim();
      return appendingToNonEmpty ? current.length > existing.length : Boolean(current);
    };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (pastedAccepted()) {
        applyCaretIfNeeded();
        return { ok: true };
      }
      await sleep(30);
    }
    if (pastedAccepted()) {
      applyCaretIfNeeded();
      return { ok: true };
    }
    return { ok: false, error: "paste_failed", detail: composerDiagnostics() };
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await sleep(75);
    if (!(editor.innerText || "").trim()) continue;
    const button = findSendButton(editor);
    if (
      button &&
      isVisibleElement(button) &&
      !button.disabled &&
      button.getAttribute("aria-disabled") !== "true"
    ) {
      if (sendDelayMs > 0) await sleep(sendDelayMs);
      button.click();
      await sleep(150);
      return { ok: true };
    }
  }
  return { ok: false, error: "send_button_not_ready", detail: composerDiagnostics() };
}

export function fillComposerAndSend(text, options = {}) {
  return insertIntoComposer(text, { append: false, autoSend: true, ...options });
}

export function createArchiveFile(buffer, filename) {
  const parts =
    buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer) ? [buffer] : [new Uint8Array(0)];
  if (typeof File === "function") {
    return new File(parts, filename, { type: "application/zip" });
  }
  return { name: filename, type: "application/zip", size: buffer?.byteLength ?? 0, buffer };
}

export function buildFileDataTransfer(files) {
  const dt = new DataTransfer();
  for (const file of files) {
    if (dt.items && typeof dt.items.add === "function") {
      dt.items.add(file);
    } else if (Array.isArray(dt.files)) {
      dt.files.push(file);
    }
  }
  return dt;
}

export function countAttachmentPreviews(scope, filenames = []) {
  const root = scope || document;
  const chips = root.querySelectorAll?.(FILE_PREVIEW_SELECTOR)?.length ?? 0;
  const text = root.textContent || "";
  const matchedNames = filenames.filter((name) => name && text.includes(name)).length;
  return { chips, matchedNames };
}

export function dispatchSyntheticDragDrop(target, dt) {
  const makeDragEvent = (type) => {
    let ev;
    if (typeof DragEvent === "function") {
      ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
    } else {
      ev = new Event(type, { bubbles: true, cancelable: true });
    }
    try {
      if (!ev.dataTransfer || (ev.dataTransfer.files?.length ?? 0) !== (dt.files?.length ?? 0)) {
        Object.defineProperty(ev, "dataTransfer", { value: dt, configurable: true });
      }
    } catch {
      /* ignore */
    }
    return ev;
  };
  target.dispatchEvent(makeDragEvent("dragenter"));
  target.dispatchEvent(makeDragEvent("dragover"));
  target.dispatchEvent(makeDragEvent("drop"));
}

export function dispatchFilePaste(editor, dt) {
  const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
  try {
    if (!ev.clipboardData || (ev.clipboardData.files?.length ?? 0) !== (dt.files?.length ?? 0)) {
      Object.defineProperty(ev, "clipboardData", { value: dt, configurable: true });
    }
  } catch {
    /* ignore */
  }
  editor.focus();
  editor.dispatchEvent(ev);
}

export async function attachFilesToComposer(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, error: "no_files" };
  }
  const editor = visibleComposer();
  if (!editor) return { ok: false, error: "no_composer", detail: composerDiagnostics() };
  const scope = editor.closest?.("input-area-v2, input-container, form") || document;
  const filenames = files.map((f) => f.name);
  const before = countAttachmentPreviews(scope, filenames);
  const isAdded = () => {
    const now = countAttachmentPreviews(scope, filenames);
    return now.chips > before.chips || now.matchedNames > before.matchedNames;
  };

  // 方式 1：页面内已有隐藏的 <input type="file">
  const fileInput =
    scope.querySelector?.('input[type="file"]') ||
    document.querySelector(
      'input-area-v2 input[type="file"], xap-attachments-file-uploader input[type="file"]',
    );
  if (fileInput) {
    const supportsMultiple = Boolean(
      fileInput.multiple || fileInput.getAttribute("multiple") !== null,
    );
    const batches = supportsMultiple || files.length === 1 ? [files] : files.map((f) => [f]);
    let assigned = false;
    for (const batch of batches) {
      const dt = buildFileDataTransfer(batch);
      try {
        fileInput.files = dt.files;
        assigned = true;
      } catch {
        try {
          Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
          assigned = true;
        } catch {
          assigned = false;
        }
      }
      if (assigned) {
        fileInput.dispatchEvent(new Event("input", { bubbles: true }));
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(80);
      }
    }
    if (assigned) {
      await waitUntil(isAdded, 450);
      return { ok: true, via: "file_input", count: files.length };
    }
  }

  // 方式 2：向输入区派发合成 dragenter/dragover/drop 事件（不弹出系统文件对话框）
  const dropTarget =
    scope.querySelector?.("xap-attachments-file-uploader") ||
    (scope !== document ? scope : editor);
  const dropDt = buildFileDataTransfer(files);
  dispatchSyntheticDragDrop(dropTarget, dropDt);
  const dropAccepted = await waitUntil(isAdded, 500);
  if (dropAccepted) {
    return { ok: true, via: "drop", count: files.length };
  }

  // 方式 3：退回向编辑器派发携带文件的 paste 事件
  const pasteDt = buildFileDataTransfer(files);
  dispatchFilePaste(editor, pasteDt);
  await waitUntil(isAdded, 450);
  return { ok: true, via: "paste_fallback", count: files.length };
}

export function findDirectTaskModeToggle() {
  const candidates = [
    ...document.querySelectorAll('button, [role="tab"], [role="radio"], [role="switch"]'),
  ];
  for (const el of candidates) {
    if (!isVisibleElement(el) || isInsideHudOrSidebar(el)) continue;
    const label = elementPrimaryLabel(el);
    const aria = (el.getAttribute("aria-label") || "").trim();
    const testId = (el.getAttribute("data-test-id") || "").toLowerCase();
    if (
      TASK_MODE_LABEL_RE.test(label) ||
      TASK_MODE_LABEL_RE.test(aria) ||
      (testId.includes("task") && testId.includes("mode"))
    ) {
      return el;
    }
  }
  return null;
}

/**
 * 自动从对话模式切换到任务模式（走共享的 enqueueModeMenuTask 串行队列，避免与推理等级切换竞态）。
 */
export function switchToTaskMode() {
  return enqueueModeMenuTask(async () => {
    const directToggle = findDirectTaskModeToggle();
    if (directToggle) {
      if (isActiveToggleElement(directToggle)) {
        return { ok: true, alreadyTask: true, via: "direct" };
      }
      if (isElementDisabled(directToggle)) {
        return { ok: false, reason: "task_mode_disabled", via: "direct" };
      }
      directToggle.click();
      await waitUntil(() => isActiveToggleElement(directToggle), 1000);
      await waitUntil(() => Boolean(visibleComposer()), 1200);
      return { ok: true, switched: true, via: "direct" };
    }

    const switchBtn = findModeSwitchButton();
    if (!switchBtn) return { ok: false, reason: "no_mode_switch" };
    if (TASK_MODE_LABEL_RE.test(elementPrimaryLabel(switchBtn))) {
      return { ok: true, alreadyTask: true, via: "mode_button" };
    }
    if (isElementDisabled(switchBtn)) {
      return { ok: false, reason: "mode_switch_disabled" };
    }

    const prevActive = document.activeElement;
    const { opened, closeIfWeOpened } = await openModeMenuSafely(switchBtn);
    if (!opened) return { ok: false, reason: "menu_open_timeout" };

    try {
      const menu = findModeMenu(switchBtn);
      const items = [
        ...(menu?.querySelectorAll(
          'gem-menu-item, [role="menuitemradio"], [role="menuitem"], button',
        ) ?? []),
      ];
      const taskItem = items.find((item) => {
        const val = (item.getAttribute("value") || "").toLowerCase();
        const testId = (item.getAttribute("data-test-id") || "").toLowerCase();
        const label = thinkingOptionLabel(item);
        const aria = (item.getAttribute("aria-label") || "").trim();
        return (
          val === "task" ||
          val === "tasks" ||
          val === "task_mode" ||
          testId.includes("task-mode") ||
          testId.includes("task_mode") ||
          TASK_MODE_LABEL_RE.test(label) ||
          TASK_MODE_LABEL_RE.test(aria)
        );
      });
      if (!taskItem) {
        await closeIfWeOpened();
        return { ok: false, reason: "task_mode_not_found" };
      }
      if (isMenuItemChecked(taskItem)) {
        await closeIfWeOpened();
        return { ok: true, alreadyTask: true, via: "mode_menu" };
      }
      if (isElementDisabled(taskItem)) {
        await closeIfWeOpened();
        return { ok: false, reason: "task_mode_disabled", via: "mode_menu" };
      }
      taskItem.click();
      await waitUntil(() => isModeMenuClosed(switchBtn), 1000);
      await waitUntil(() => Boolean(visibleComposer()), 1200);
      return { ok: true, switched: true, via: "mode_menu" };
    } finally {
      if (
        prevActive &&
        prevActive !== document.activeElement &&
        prevActive.isConnected &&
        typeof prevActive.focus === "function"
      ) {
        try {
          prevActive.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    }
  });
}
