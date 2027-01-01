// 读取依据请求生命周期 Hook：管理回执拉取、重读原页与引用复核的中止控制、防串读与撤权清态。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getReadReceipt,
  type ReadReceipt,
  type ReferenceReview,
  type RereadPage,
  rereadReceiptPage,
  reviewReferences,
} from '../../../shared/api/receipts';
import { isAbortOrStaleError, type RequestClient } from '../../../shared/api/requests';
import {
  buildReviewReferencesRequest,
  type ClassifiedReceiptError,
  classifyReceiptError,
  type ReceiptEvidenceTarget,
} from '../model/receiptReview';

export type ReceiptVerificationView = 'reread' | 'review';

export interface UseReceiptEvidenceOptions {
  readonly open: boolean;
  readonly target: ReceiptEvidenceTarget | null;
  readonly ontology: string;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
}

export interface UseReceiptEvidenceResult {
  readonly receipt: ReadReceipt | null;
  readonly receiptLoading: boolean;
  readonly receiptError: ClassifiedReceiptError | null;
  readonly selectedPage: number;
  readonly rereadData: RereadPage | null;
  readonly rereadLoading: boolean;
  readonly rereadError: ClassifiedReceiptError | null;
  readonly reviewData: ReferenceReview | null;
  readonly reviewLoading: boolean;
  readonly reviewError: ClassifiedReceiptError | null;
  readonly activeView: ReceiptVerificationView | null;
  readonly resultScrollTick: number;
  readonly setActiveView: (view: ReceiptVerificationView) => void;
  readonly selectPage: (nextPage: number) => void;
  readonly retryReceipt: () => void;
  readonly runReread: () => Promise<void>;
  readonly runReview: () => Promise<void>;
}

/** 将文本复制到剪贴板，在无 Clipboard API 环境下回退 textarea 复制。 */
async function copyTextToClipboard(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // 忽略剪贴板权限异常并走降级路径
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/** 管理读取依据弹窗内各项编号的短时“已复制”反馈，并在弹窗关闭或卸载时清理定时器。 */
export function useCopyFeedback(resetSignal: string): {
  readonly copiedKey: string | null;
  readonly copyValue: (key: string, value: string) => Promise<void>;
} {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearTimer();
    setCopiedKey(null);
  }, [resetSignal, clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  const copyValue = useCallback(
    async (key: string, value: string) => {
      const ok = await copyTextToClipboard(value);
      if (!ok) {
        return;
      }
      setCopiedKey(key);
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
        timerRef.current = null;
      }, 1800);
    },
    [clearTimer],
  );

  return { copiedKey, copyValue };
}

/** 集中管理读取依据弹窗的三类真实接口请求，确保切换上下文、关闭或撤权时彻底隔离过时响应与旧数据。 */
export function useReceiptEvidence({
  open,
  target,
  ontology,
  scopeKey,
  requestClient,
}: UseReceiptEvidenceOptions): UseReceiptEvidenceResult {
  const [receipt, setReceipt] = useState<ReadReceipt | null>(null);
  const [receiptLoading, setReceiptLoading] = useState(false);
  const [receiptError, setReceiptError] = useState<ClassifiedReceiptError | null>(null);

  const [selectedPage, setSelectedPage] = useState(1);
  const [rereadData, setRereadData] = useState<RereadPage | null>(null);
  const [rereadLoading, setRereadLoading] = useState(false);
  const [rereadError, setRereadError] = useState<ClassifiedReceiptError | null>(null);

  const [reviewData, setReviewData] = useState<ReferenceReview | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<ClassifiedReceiptError | null>(null);

  const [activeView, setActiveViewState] = useState<ReceiptVerificationView | null>(null);
  const [resultScrollTick, setResultScrollTick] = useState(0);

  const receiptAbortRef = useRef<AbortController | null>(null);
  const receiptSeqRef = useRef(0);
  const rereadAbortRef = useRef<AbortController | null>(null);
  const rereadSeqRef = useRef(0);
  const reviewAbortRef = useRef<AbortController | null>(null);
  const reviewSeqRef = useRef(0);

  const abortAllRequests = useCallback(() => {
    receiptAbortRef.current?.abort();
    receiptAbortRef.current = null;
    rereadAbortRef.current?.abort();
    rereadAbortRef.current = null;
    reviewAbortRef.current?.abort();
    reviewAbortRef.current = null;
  }, []);

  const resetAllState = useCallback(() => {
    abortAllRequests();
    receiptSeqRef.current += 1;
    rereadSeqRef.current += 1;
    reviewSeqRef.current += 1;
    setReceipt(null);
    setReceiptLoading(false);
    setReceiptError(null);
    setRereadData(null);
    setRereadLoading(false);
    setRereadError(null);
    setReviewData(null);
    setReviewLoading(false);
    setReviewError(null);
    setActiveViewState(null);
  }, [abortAllRequests]);

  const clearOnAccessRevoked = useCallback((classified: ClassifiedReceiptError) => {
    // 撤权时立即清空所有旧回执、旧重读与旧复核结果，仅保留可追踪错误与请求号
    rereadAbortRef.current?.abort();
    rereadAbortRef.current = null;
    rereadSeqRef.current += 1;
    reviewAbortRef.current?.abort();
    reviewAbortRef.current = null;
    reviewSeqRef.current += 1;
    setReceipt(null);
    setReceiptError(classified);
    setRereadData(null);
    setRereadLoading(false);
    setRereadError(null);
    setReviewData(null);
    setReviewLoading(false);
    setReviewError(null);
    setActiveViewState(null);
  }, []);

  useEffect(() => abortAllRequests, [abortAllRequests]);

  const loadReceiptDetail = useCallback(
    async (receiptId: string, defaultPage: number) => {
      receiptAbortRef.current?.abort();
      const controller = new AbortController();
      receiptAbortRef.current = controller;
      const mySeq = ++receiptSeqRef.current;

      setReceiptLoading(true);
      setReceiptError(null);

      try {
        const fetched = await getReadReceipt(requestClient, receiptId, controller.signal);
        if (controller.signal.aborted || mySeq !== receiptSeqRef.current) {
          return;
        }
        if (fetched.receipt !== receiptId || fetched.release !== target?.release) {
          throw new Error('回执与原查询的发布或编号不一致，请重试。');
        }
        setReceipt(fetched);
        setReceiptError(null);
        const maxPage = Math.max(1, fetched.pages || 1);
        setSelectedPage(Math.min(Math.max(1, defaultPage), maxPage));
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          mySeq !== receiptSeqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        setReceipt(null);
        setReceiptError(classifyReceiptError(err, 'receipt'));
      } finally {
        if (mySeq === receiptSeqRef.current) {
          setReceiptLoading(false);
        }
      }
    },
    [requestClient, target?.release],
  );

  const targetReceiptId = target?.receiptId ?? null;
  const targetOrigin = target?.origin ?? null;
  const targetCurrentPage = target?.currentPage ?? 1;

  useEffect(() => {
    resetAllState();
    if (!open || !targetReceiptId) {
      return;
    }
    setSelectedPage(Math.max(1, targetCurrentPage));
    void loadReceiptDetail(targetReceiptId, targetCurrentPage);
  }, [open, targetReceiptId, targetOrigin, targetCurrentPage, scopeKey, resetAllState, loadReceiptDetail]);

  const retryReceipt = useCallback(() => {
    if (!targetReceiptId) {
      return;
    }
    void loadReceiptDetail(targetReceiptId, targetCurrentPage);
  }, [loadReceiptDetail, targetCurrentPage, targetReceiptId]);

  const selectPage = useCallback((nextPage: number) => {
    if (!Number.isFinite(nextPage) || nextPage < 1) {
      return;
    }
    rereadAbortRef.current?.abort();
    rereadAbortRef.current = null;
    rereadSeqRef.current += 1;
    setSelectedPage(nextPage);
    setRereadData(null);
    setRereadError(null);
    setRereadLoading(false);
  }, []);

  const setActiveView = useCallback((view: ReceiptVerificationView) => {
    setActiveViewState(view);
    setResultScrollTick((tick) => tick + 1);
  }, []);

  const runReread = useCallback(async () => {
    if (!receipt || !receipt.replayable) {
      return;
    }
    const maxPage = Math.max(1, receipt.pages || 1);
    const boundedPage = Math.min(Math.max(1, selectedPage), maxPage);

    rereadAbortRef.current?.abort();
    const controller = new AbortController();
    rereadAbortRef.current = controller;
    const mySeq = ++rereadSeqRef.current;

    setActiveViewState('reread');
    setRereadLoading(true);
    setRereadError(null);
    setRereadData(null);
    setResultScrollTick((tick) => tick + 1);

    try {
      const pageRes = await rereadReceiptPage(
        requestClient,
        receipt.receipt,
        boundedPage,
        controller.signal,
      );
      if (controller.signal.aborted || mySeq !== rereadSeqRef.current) {
        return;
      }
      // 重读接口按原回执绑定清单，不再回传 dataSnapshot。
      if (pageRes.receipt !== receipt.receipt || pageRes.release !== receipt.release || pageRes.page !== boundedPage) {
        throw new Error('重读结果与原回执或页码不一致，请重试。');
      }
      setRereadData(pageRes);
      setRereadError(null);
      setResultScrollTick((tick) => tick + 1);
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        mySeq !== rereadSeqRef.current ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const classified = classifyReceiptError(err, 'reread');
      if (classified.isAccessRevoked) {
        clearOnAccessRevoked(classified);
        return;
      }
      setRereadData(null);
      setRereadError(classified);
      setResultScrollTick((tick) => tick + 1);
    } finally {
      if (mySeq === rereadSeqRef.current) {
        setRereadLoading(false);
      }
    }
  }, [clearOnAccessRevoked, receipt, requestClient, selectedPage]);

  const runReview = useCallback(async () => {
    if (!receipt || !receipt.replayable || !target || !ontology) {
      return;
    }
    reviewAbortRef.current?.abort();
    const controller = new AbortController();
    reviewAbortRef.current = controller;
    const mySeq = ++reviewSeqRef.current;

    setActiveViewState('review');
    setReviewLoading(true);
    setReviewError(null);
    setReviewData(null);
    setResultScrollTick((tick) => tick + 1);

    try {
      const body = buildReviewReferencesRequest(ontology, target, receipt.receipt);
      const res = await reviewReferences(requestClient, body, controller.signal);
      if (controller.signal.aborted || mySeq !== reviewSeqRef.current) {
        return;
      }
      const hasDeniedCheck = res.items.some((item) => item.access === 'denied');
      if (hasDeniedCheck) {
        // 复核返回无权结论时同步清空此前缓存的重读原页结果，避免旧权限数据滞留弹窗
        rereadAbortRef.current?.abort();
        rereadAbortRef.current = null;
        rereadSeqRef.current += 1;
        setRereadData(null);
        setRereadError(null);
        setRereadLoading(false);
      }
      setReviewData(res);
      setReviewError(null);
      setResultScrollTick((tick) => tick + 1);
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        mySeq !== reviewSeqRef.current ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const classified = classifyReceiptError(err, 'review');
      if (classified.isAccessRevoked) {
        clearOnAccessRevoked(classified);
        return;
      }
      setReviewData(null);
      setReviewError(classified);
      setResultScrollTick((tick) => tick + 1);
    } finally {
      if (mySeq === reviewSeqRef.current) {
        setReviewLoading(false);
      }
    }
  }, [clearOnAccessRevoked, ontology, receipt, requestClient, target]);

  return {
    receipt,
    receiptLoading,
    receiptError,
    selectedPage,
    rereadData,
    rereadLoading,
    rereadError,
    reviewData,
    reviewLoading,
    reviewError,
    activeView,
    resultScrollTick,
    setActiveView,
    selectPage,
    retryReceipt,
    runReread,
    runReview,
  };
}
