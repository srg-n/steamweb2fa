import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Inbox,
  RefreshCw,
  CheckCircle2,
  XCircle,
  ArrowRightLeft,
  ShoppingBag,
  LogIn,
  AlertCircle,
  ExternalLink,
  Zap,
  StopCircle
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { accountApi, steamApi } from '../api';
import type { AccountSummary } from '../services/storage';
import type { ConfirmationItem } from '../services/steamClient';
import { isSessionError } from '../services/steamErrors';
import { Card } from '../components/ui/Card';
import { SessionRefreshCard } from '../components/SessionRefreshCard';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { useDialogs } from '../components/ui/ConfirmDialog';

const BATCH_CHUNK_SIZE = 20;

export function ConfirmationsPage() {
  const { t } = useTranslation();
  const { confirm } = useDialogs();
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [confirmations, setConfirmations] = useState<ConfirmationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    current: number;
    total: number;
    percent: number;
    successCount: number;
  } | null>(null);
  const abortBatchRef = useRef(false);
  const [autoConfirmEnabled, setAutoConfirmEnabled] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [isCorsBlocked, setIsCorsBlocked] = useState(false);
  const [directSteamUrl, setDirectSteamUrl] = useState<string>('https://steamcommunity.com/mobileconf/conf');
  // Steam reddettiği hesaplar; kullanıcı buradan oturumu yenileyebilir.
  const [expiredAccountIds, setExpiredAccountIds] = useState<string[]>([]);

  // Auto-refresh interval (in seconds, 0 = off)
  const [autoRefreshSec, setAutoRefreshSec] = useState<number>(30);
  const [isRateLimited, setIsRateLimited] = useState(false);
  const [rateLimitTimer, setRateLimitTimer] = useState<number>(0);

  const loadAccounts = useCallback(async () => {
    const res = await accountApi.list();
    setAccounts(res.items);
  }, []);

  // Rate limit cooldown countdown timer
  useEffect(() => {
    if (rateLimitTimer <= 0) {
      if (isRateLimited) setIsRateLimited(false);
      return;
    }
    const timer = setInterval(() => {
      setRateLimitTimer((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [rateLimitTimer, isRateLimited]);

  const fetchConfirmations = useCallback(async () => {
    setLoading(true);
    setMessage(null);
    setIsCorsBlocked(false);
    try {
      const url = await steamApi.getDirectConfirmationUrl(selectedAccountId);
      setDirectSteamUrl(url);

      if (selectedAccountId === 'all') {
        const res = await steamApi.allConfirmations();
        setConfirmations(res.items);
        setExpiredAccountIds(res.sessionExpiredAccountIds);
      } else {
        const items = await steamApi.confirmations(selectedAccountId);
        setConfirmations(items);
        setExpiredAccountIds([]);
      }
    } catch (err: any) {
      if (err?.message?.includes('RATE_LIMITED') || err?.message?.includes('429')) {
        setIsRateLimited(true);
        setRateLimitTimer(45);
        setMessage({
          text: `⚠️ ${t('confirmations.rateLimitError')}`,
          type: 'error'
        });
      } else if (err?.message === 'CORS_BLOCKED') {
        setIsCorsBlocked(true);
      } else {
        if (isSessionError(err)) {
          // Steam oturumu reddetti: hesabı hatırlat ki kart görünsün.
          const ids = err?.accountId ? [err.accountId] : [];
          setExpiredAccountIds(ids);
        } else {
          setExpiredAccountIds([]);
        }
        setMessage({
          text: err?.message || t('confirmations.fetchFailed'),
          type: 'error'
        });
      }
    } finally {
      setLoading(false);
    }
  }, [selectedAccountId, t]);

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    fetchConfirmations();
  }, [fetchConfirmations]);

  // Auto-refresh timer (automatically paused when rate limited)
  useEffect(() => {
    if (autoRefreshSec <= 0 || isRateLimited) return;
    const interval = setInterval(fetchConfirmations, autoRefreshSec * 1000);
    return () => clearInterval(interval);
  }, [autoRefreshSec, fetchConfirmations, isRateLimited]);

  const handleRespond = async (item: ConfirmationItem, accept: boolean) => {
    setProcessingId(item.id);
    setMessage(null);
    try {
      const success = await steamApi.respond(item.accountId, item.id, item.nonce, accept);
      if (success) {
        setConfirmations((prev) => prev.filter((c) => c.id !== item.id));
        setMessage({
          text: accept ? t('confirmations.acceptedToast') : t('confirmations.rejectedToast'),
          type: 'success'
        });
      } else {
        setMessage({
          text: t('confirmations.steamFailure'),
          type: 'error'
        });
      }
    } catch (err: any) {
      if (err?.message?.includes('RATE_LIMITED') || err?.message?.includes('429')) {
        setIsRateLimited(true);
        setRateLimitTimer(45);
      }
      setMessage({
        text: err?.message || t('confirmations.commError'),
        type: 'error'
      });
    } finally {
      setProcessingId(null);
    }
  };

  const handleBatch = async (accept: boolean, isAuto = false) => {
    // Auto-Confirm must NEVER accept Steam login prompts (`type === 'login'`
    // or `auth:` IDs) without explicit user action — only trade & market items.
    const targets = isAuto
      ? confirmations.filter((item) => (item.type === 'trade' || item.type === 'market') && !item.id.startsWith('auth:'))
      : confirmations;

    if (targets.length === 0 || batchBusy) return;
    if (!isAuto) {
      const actionName = accept ? t('confirmations.acceptAll') : t('confirmations.rejectAll');
      const accepted = await confirm({
        title: actionName,
        message: t('confirmations.batchBody', { count: targets.length }),
        tone: accept ? 'default' : 'danger',
        confirmLabel: actionName
      });
      if (!accepted) return;
    }

    setBatchBusy(true);
    abortBatchRef.current = false;
    setMessage(null);
    let successCount = 0;
    let processedCount = 0;
    const total = targets.length;
    setBatchProgress({ current: 0, total, percent: 0, successCount: 0 });

    try {
      // Group legacy trade/market confirmations by account and chunk them for
      // Steam's native `multiajaxop` endpoint (up to 20 items per HTTP request).
      const legacyByAccount = new Map<string, ConfirmationItem[]>();
      const authItems: ConfirmationItem[] = [];
      for (const item of targets) {
        if (item.id.startsWith('auth:')) {
          authItems.push(item);
        } else {
          const list = legacyByAccount.get(item.accountId);
          if (list) list.push(item);
          else legacyByAccount.set(item.accountId, [item]);
        }
      }

      const chunks: Array<{ accountId: string; items: ConfirmationItem[] }> = [];
      for (const [accountId, items] of legacyByAccount.entries()) {
        for (let i = 0; i < items.length; i += BATCH_CHUNK_SIZE) {
          chunks.push({ accountId, items: items.slice(i, i + BATCH_CHUNK_SIZE) });
        }
      }

      let hitRateLimit = false;
      for (let c = 0; c < chunks.length; c++) {
        if (abortBatchRef.current) break;
        const { accountId, items } = chunks[c];
        const { succeededIds, rateLimited } = await steamApi.respondBatch(
          accountId,
          items.map((it) => ({ id: it.id, nonce: it.nonce })),
          accept,
          () => abortBatchRef.current
        );

        if (succeededIds.length > 0) {
          const succeededSet = new Set(succeededIds);
          successCount += succeededIds.length;
          setConfirmations((prev) => prev.filter((item) => !succeededSet.has(item.id)));
        }

        processedCount += items.length;
        setBatchProgress({
          current: processedCount,
          total,
          percent: Math.round((processedCount / total) * 100),
          successCount
        });

        if (rateLimited && succeededIds.length === 0) {
          hitRateLimit = true;
          setIsRateLimited(true);
          setRateLimitTimer(45);
          break;
        }

        // Short pause only between multi-item chunks
        if (c < chunks.length - 1 && !abortBatchRef.current) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }

      // AuthSession login items (only possible on manual batch) still use individual calls.
      for (let i = 0; i < authItems.length; i++) {
        if (abortBatchRef.current || hitRateLimit) break;
        const item = authItems[i];
        let ok = false;
        try {
          ok = await steamApi.respond(item.accountId, item.id, item.nonce, accept);
        } catch (err: any) {
          if (err?.message?.includes('RATE_LIMITED') || err?.message?.includes('429')) {
            await new Promise((r) => setTimeout(r, 3500));
            try {
              ok = await steamApi.respond(item.accountId, item.id, item.nonce, accept);
            } catch {
              // continue
            }
          }
        }

        if (ok) {
          successCount++;
          setConfirmations((prev) => prev.filter((c) => c.id !== item.id));
        }

        processedCount++;
        setBatchProgress({
          current: processedCount,
          total,
          percent: Math.round((processedCount / total) * 100),
          successCount
        });

        if (i < authItems.length - 1 && !abortBatchRef.current) {
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      setBatchProgress(null);
      if (!isAuto || successCount < total || abortBatchRef.current) {
        await fetchConfirmations();
      }
      const action = accept ? t('confirmations.accepted') : t('confirmations.rejected');
      setMessage({
        text: t('confirmations.batchComplete', { count: successCount, total, action }),
        type: 'success'
      });
    } finally {
      setBatchProgress(null);
      setBatchBusy(false);
    }
  };

  const autoConfirmableCount = useMemo(
    () => confirmations.filter((c) => (c.type === 'trade' || c.type === 'market') && !c.id.startsWith('auth:')).length,
    [confirmations]
  );

  const handleToggleAutoConfirm = () => {
    const next = !autoConfirmEnabled;
    setAutoConfirmEnabled(next);
    if (next) {
      const fastInterval = selectedAccountId === 'all' && accounts.length > 2 ? 10 : 5;
      if (autoRefreshSec === 0 || autoRefreshSec > 10) {
        setAutoRefreshSec(fastInterval);
      }
      if (!loading && !batchBusy && !isRateLimited && autoConfirmableCount === 0) {
        void fetchConfirmations();
      }
    }
  };

  // Auto-confirm effect.
  // handleBatch is intentionally omitted: it is recreated on every render, so
  // depending on it would re-trigger auto-confirm continuously. The listed
  // state guards (batchBusy/loading/autoConfirmableCount) are what gate it.
  useEffect(() => {
    if (autoConfirmEnabled && autoConfirmableCount > 0 && !batchBusy && !loading && !isRateLimited) {
      handleBatch(true, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConfirmEnabled, autoConfirmableCount, batchBusy, loading, isRateLimited]);

  const missingSessionAccounts = useMemo(() => {
    return accounts.filter(
      (a) => !a.secretFields.includes('session.steamLoginSecure') && !a.secretFields.includes('session.oauthToken')
    );
  }, [accounts]);

  // Steam oturumu reddetti hesaplar: kullanıcı buradan yenileyebilsin.
  const expiredAccounts = useMemo(
    () => accounts.filter((a) => expiredAccountIds.includes(a.id)),
    [accounts, expiredAccountIds]
  );

  return (
    <div className="space-y-4 max-w-full overflow-hidden">
      {expiredAccounts.map((account) => (
        <SessionRefreshCard
          key={account.id}
          accountId={account.id}
          accountAlias={account.alias}
          onDismiss={() =>
            setExpiredAccountIds((prev) => prev.filter((id) => id !== account.id))
          }
          onRefreshed={async () => {
            setMessage({ text: t('sessionRefresh.success'), type: 'success' });
            await fetchConfirmations();
          }}
        />
      ))}
      {/* Rate Limit Warning Banner */}
      {isRateLimited && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3.5 sm:p-4 text-xs sm:text-sm text-amber-300 flex items-start gap-2.5 shadow-glow">
          <AlertCircle size={18} className="text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-bold text-white flex items-center gap-2">
              <span>{t('confirmations.rateLimitTitle')}</span>
              <span className="font-mono text-[11px] bg-amber-500/20 px-2 py-0.5 rounded-full text-amber-400">
                {t('confirmations.rateLimitWait', { seconds: rateLimitTimer })}
              </span>
            </div>
            <p className="text-base-300 text-[12px] leading-relaxed">
              {t('confirmations.rateLimitDesc', { seconds: rateLimitTimer })}
            </p>
          </div>
        </div>
      )}

      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 w-full">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold flex items-center gap-2">
            <Inbox className="text-accent-500" />
            {t('confirmations.title')}
          </h1>
          <p className="text-xs sm:text-sm text-base-500">
            {t('confirmations.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          {/* Account Filter */}
          <select
            className="input-base text-xs sm:text-sm py-1.5 h-8 sm:h-9 flex-1 sm:flex-none min-w-[120px]"
            value={selectedAccountId}
            onChange={(e) => setSelectedAccountId(e.target.value)}
          >
            <option value="all">{t('confirmations.allAccounts')} ({accounts.length})</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.alias} ({acc.accountName})
              </option>
            ))}
          </select>

          {/* Auto refresh select */}
          <select
            className="input-base text-xs py-1.5 h-8 sm:h-9 w-auto"
            value={autoRefreshSec}
            onChange={(e) => setAutoRefreshSec(Number(e.target.value))}
            title={t('confirmations.autoRefreshTitle')}
          >
            <option value={0}>{t('confirmations.autoOff')}</option>
            <option value={5}>{t('confirmations.autoSeconds', { seconds: 5 })}</option>
            <option value={10}>{t('confirmations.autoSeconds', { seconds: 10 })}</option>
            <option value={15}>{t('confirmations.autoSeconds', { seconds: 15 })}</option>
            <option value={30}>{t('confirmations.autoSeconds', { seconds: 30 })}</option>
            <option value={60}>{t('confirmations.autoSeconds', { seconds: 60 })}</option>
          </select>

          {/* Direct Steam Confirmation Link */}
          <a
            href={directSteamUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="button-secondary h-8 sm:h-9 px-2.5 sm:px-3 text-xs gap-1.5 flex items-center hover:border-accent-500 hover:text-accent-500 rounded-xl"
            title={t('confirmations.openOnSteam')}
          >
            <ExternalLink size={13} />
            <span className="hidden xs:inline">{t('confirmations.openOnSteamShort')}</span>
          </a>

          {/* Manual Refresh Button */}
          <Button
            variant="secondary"
            className="h-8 sm:h-9 px-2.5 sm:px-3 text-xs gap-1.5 rounded-xl"
            onClick={fetchConfirmations}
            disabled={loading || isRateLimited}
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            <span className="hidden xs:inline">{t('confirmations.refresh')}</span>
          </Button>

          {/* Auto-Confirm Toggle */}
          <Button
            variant="secondary"
            className={`h-8 sm:h-9 px-2.5 sm:px-3 text-xs gap-1.5 rounded-xl transition-all ${
              autoConfirmEnabled
                ? 'bg-amber-500/20 text-amber-400 border-amber-500/40 shadow-glow'
                : 'text-base-400'
            }`}
            onClick={handleToggleAutoConfirm}
            title={t('confirmations.autoTitle')}
          >
            <Zap size={13} className={autoConfirmEnabled ? 'text-amber-400 fill-amber-400' : ''} />
            <span>
              {autoConfirmEnabled ? t('confirmations.autoOn') : t('confirmations.autoOffShort')}
            </span>
          </Button>

          {/* Batch Actions */}
          {confirmations.length > 0 && (
            <div className="flex items-center gap-1.5 w-full sm:w-auto mt-1 sm:mt-0">
              <Button
                variant="primary"
                className="flex-1 sm:flex-none h-8 sm:h-9 px-3 text-xs gap-1 bg-emerald-600 hover:bg-emerald-700 rounded-xl font-bold"
                onClick={() => handleBatch(true)}
                disabled={batchBusy || loading || isRateLimited}
              >
                <CheckCircle2 size={14} />
                {t('confirmations.acceptAll')} ({confirmations.length})
              </Button>
              <Button
                variant="danger"
                className="h-8 sm:h-9 px-3 text-xs gap-1 rounded-xl"
                onClick={() => handleBatch(false)}
                disabled={batchBusy || loading || isRateLimited}
              >
                <XCircle size={14} />
                <span className="hidden xs:inline">{t('confirmations.rejectAll')}</span>
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* Live Batch Progress Bar */}
      {batchProgress && (
        <Card className="p-4 border-accent-500/40 bg-accent-500/10 space-y-2.5 rounded-2xl shadow-glow">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <RefreshCw size={16} className="animate-spin text-accent-500" />
              <span className="font-bold text-sm text-white">
                {t('confirmations.batchProcessing', {
                  current: batchProgress.current,
                  total: batchProgress.total,
                  percent: batchProgress.percent
                })}
              </span>
            </div>
            <Button
              variant="danger"
              className="h-7 px-3 text-xs gap-1 bg-red-600/80 hover:bg-red-600 text-white"
              onClick={() => {
                abortBatchRef.current = true;
                setAutoConfirmEnabled(false);
              }}
            >
              <StopCircle size={14} />
              {t('common.cancel')}
            </Button>
          </div>
          <div className="w-full bg-black/60 rounded-full h-2.5 overflow-hidden border border-white/10">
            <div
              className="bg-[#00d2ff] h-2.5 transition-all duration-200 rounded-full shadow-glow"
              style={{ width: `${batchProgress.percent}%` }}
            />
          </div>
          <div className="text-[11px] text-base-400 flex justify-between">
            <span>{t('confirmations.rateLimitSafe')}</span>
            <span className="text-emerald-400 font-mono font-bold">
              {t('confirmations.batchSuccessCount', { count: batchProgress.successCount })}
            </span>
          </div>
        </Card>
      )}

      {/* Message Banner */}
      {message && (
        <div
          className={`flex items-center gap-2 rounded-xl p-3 text-sm border ${
            message.type === 'success'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
              : 'border-danger/30 bg-danger/10 text-danger'
          }`}
        >
          {message.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          <span>{message.text}</span>
        </div>
      )}

      {/* CORS Blocked Info & 1-Click Steam Direct Open */}
      {isCorsBlocked && (
        <Card className="p-5 border-amber-500/40 bg-amber-500/5 space-y-4 rounded-2xl">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400 border border-amber-500/30">
              <AlertCircle size={22} />
            </div>
            <div className="space-y-1.5 flex-1">
              <h3 className="font-bold text-base text-white flex items-center gap-2">
                {t('confirmations.corsTitle')}
              </h3>
              <p className="text-xs sm:text-sm text-base-300 leading-relaxed">
                {t('confirmations.corsDesc')}
              </p>
            </div>
          </div>

          <div className="pt-2 border-t border-white/[0.08] flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
            <div className="text-xs text-base-400">
              💡 <strong>{t('confirmations.quickSolution')}</strong>
            </div>

            <a
              href={directSteamUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="button-primary h-10 px-5 text-xs font-bold gap-2 flex items-center justify-center bg-[#00d2ff] hover:bg-[#38bdf8] text-black shadow-glow"
            >
              <span>{t('confirmations.openOnSteam')}</span>
              <ExternalLink size={15} />
            </a>
          </div>

          <div className="rounded-xl border border-white/[0.06] bg-black/50 p-3 text-xs text-base-400 space-y-1.5">
            <div className="font-semibold text-white/90">
              🚀 {t('confirmations.corsOptionsTitle')}
            </div>
            <ul className="list-disc list-inside space-y-1 pl-1 text-[12px]">
              <li>{t('confirmations.corsOpt1')}</li>
              <li>{t('confirmations.corsOpt2')}</li>
            </ul>
          </div>
        </Card>
      )}

      {/* Missing session alert for accounts */}
      {missingSessionAccounts.length > 0 && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-base-700 dark:text-base-300 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertCircle size={18} className="text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="font-bold text-white">
                {t('confirmations.missingSessionTitle', { count: missingSessionAccounts.length })}
              </div>
              <p className="text-base-400 text-[11px] leading-relaxed">
                {t('confirmations.missingSessionDesc')}
              </p>
            </div>
          </div>
          <Link
            to={`/accounts/${missingSessionAccounts[0].id}`}
            className="button-primary h-8 px-3 text-xs font-bold gap-1.5 self-start sm:self-center flex-shrink-0 bg-[#00d2ff] hover:bg-[#38bdf8] text-black"
          >
            {t('confirmations.addCookie')} <ExternalLink size={12} />
          </Link>
        </div>
      )}

      {/* Confirmation Items List */}
      <div className="space-y-3">
        {confirmations.map((item) => {
          const isBusy = processingId === item.id || batchBusy;

          return (
            <Card
              key={item.id}
              className="relative overflow-hidden rounded-2xl border border-base-200/80 bg-white/90 p-4 transition-all duration-200 hover:border-accent-500/50 hover:shadow-md dark:border-white/[0.08] dark:bg-[#07070a] dark:hover:border-[#00d2ff]/50 dark:hover:shadow-glow"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0">
                  <div
                    className={`mt-1 flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-2xl border ${
                      item.type === 'login'
                        ? 'border-purple-500/30 bg-purple-500/15 text-purple-400'
                        : item.type === 'market'
                          ? 'border-amber-500/30 bg-amber-500/15 text-amber-400'
                          : 'border-accent-500/30 bg-accent-500/15 text-[#00d2ff]'
                    }`}
                  >
                    {item.type === 'login' && <LogIn size={22} />}
                    {item.type === 'market' && <ShoppingBag size={22} />}
                    {item.type === 'trade' && <ArrowRightLeft size={22} />}
                    {item.type === 'other' && <AlertCircle size={22} />}
                  </div>

                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-extrabold text-sm sm:text-base text-base-900 dark:text-white">
                        {item.headline}
                      </span>
                      <Badge variant="primary" className="text-[10px]">
                        {item.accountAlias}
                      </Badge>
                      <Badge
                        variant={item.type === 'login' ? 'warning' : 'success'}
                        className="text-[10px] capitalize"
                      >
                        {item.type}
                      </Badge>
                    </div>

                    <p className="text-xs sm:text-sm text-base-600 dark:text-base-300 break-words leading-relaxed">
                      {item.summary}
                    </p>

                    <div className="text-[11px] font-mono text-base-400 dark:text-base-500">
                      ID: {item.id}
                    </div>
                  </div>
                </div>

                {/* Accept / Decline Action Buttons */}
                <div className="flex items-center gap-2 w-full sm:w-auto justify-end sm:justify-start flex-shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-base-200/60 dark:border-white/[0.06]">
                  <Button
                    variant="primary"
                    className="flex-1 sm:flex-none h-9 px-4 text-xs font-bold gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-black dark:hover:bg-emerald-400 shadow-glow-emerald rounded-xl"
                    disabled={isBusy || isRateLimited}
                    onClick={() => handleRespond(item, true)}
                  >
                    <CheckCircle2 size={15} />
                    {t('confirmations.accept')}
                  </Button>
                  <Button
                    variant="danger"
                    className="flex-1 sm:flex-none h-9 px-4 text-xs font-bold gap-1.5 shadow-sm dark:bg-red-500/20 dark:text-red-400 dark:border-red-500/30 dark:hover:bg-red-600 dark:hover:text-white rounded-xl"
                    disabled={isBusy || isRateLimited}
                    onClick={() => handleRespond(item, false)}
                  >
                    <XCircle size={15} />
                    {t('confirmations.reject')}
                  </Button>
                </div>
              </div>
            </Card>
          );
        })}

        {/* Empty state */}
        {!loading && confirmations.length === 0 && (
          <div className="rounded-3xl border-2 border-dashed border-base-200 dark:border-white/[0.08] p-8 sm:p-14 text-center dark:bg-black/50">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-base-100 dark:bg-white/[0.04] text-base-400 dark:text-base-500 mb-3">
              <Inbox size={32} />
            </div>
            <h3 className="text-base font-bold text-base-800 dark:text-white">
              {t('confirmations.noPending')}
            </h3>
            <p className="mt-1 text-xs text-base-500 dark:text-base-400 max-w-sm mx-auto leading-relaxed">
              {t('confirmations.noPendingHint')}
            </p>
            <Button
              variant="secondary"
              className="mt-5 text-xs gap-1.5 h-9 px-4"
              onClick={fetchConfirmations}
            >
              <RefreshCw size={13} />
              {t('confirmations.checkAgain')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
