'use client';

import React, { useEffect, useState } from 'react';
import type { PersonalizationState } from '@platform/contracts';
import {
  AUTH_BROADCAST_CHANNEL,
  CROSS_TAB_SIGNAL_STORAGE_KEY,
} from '../../auth/model/session-state.ts';
import { fetchPersonalizationState } from '../model/personalization-context.ts';
import styles from '../styles/discovery-panels.module.css';

const PERSONALIZATION_SYNC_STORAGE_KEY = 'cinora_discovery_personalization_sync_v1';

function createOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function broadcastPersonalizationSync(type: 'UPDATED' | 'RESET', revision: number): void {
  if (typeof BroadcastChannel !== 'undefined') {
    const ch = new BroadcastChannel('cinora_discovery_personalization');
    ch.postMessage({ type, revision });
    ch.close();
  }
  try {
    window.localStorage?.setItem(
      PERSONALIZATION_SYNC_STORAGE_KEY,
      JSON.stringify({ type, revision, ts: Date.now() }),
    );
  } catch {
    // Ignore storage restrictions
  }
}

interface PersonalizationControlsProps {
  onStateChanged?: (next: PersonalizationState) => void;
  compact?: boolean;
}

const DEFAULT_PUBLIC_STATE: PersonalizationState = {
  scopeType: 'PUBLIC',
  scopeMarker: 'public:default',
  stateRevision: 0,
  mode: 'OFF',
  status: 'OFF',
  guestLease: null,
  learnedSummary: {
    preferredGenres: [],
    preferredCinemas: [],
    preferredFormats: [],
    signalCount: 0,
  },
  issues: [],
};

export function PersonalizationControls({
  onStateChanged,
  compact = false,
}: PersonalizationControlsProps) {
  const [state, setState] = useState<PersonalizationState>(DEFAULT_PUBLIC_STATE);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    const sync = async () => {
      const latest = await fetchPersonalizationState();
      if (!mounted) return;
      if (latest) {
        setState(latest);
        onStateChanged?.(latest);
      }
      setLoaded(true);
    };
    void sync();

    const onFocus = () => {
      void sync();
    };
    window.addEventListener('focus', onFocus);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel('cinora_discovery_personalization');
      channel.onmessage = () => {
        void sync();
      };
    }

    let authChannel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      authChannel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      authChannel.onmessage = () => {
        void sync();
      };
    }

    const onStorage = (ev: StorageEvent) => {
      if (
        ev.key === PERSONALIZATION_SYNC_STORAGE_KEY ||
        ev.key === CROSS_TAB_SIGNAL_STORAGE_KEY
      ) {
        void sync();
      }
    };
    window.addEventListener('storage', onStorage);

    return () => {
      mounted = false;
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('storage', onStorage);
      channel?.close();
      authChannel?.close();
    };
  }, [onStateChanged]);

  const isRestricted =
    state.status === 'PENDING_CLOSURE' ||
    state.status === 'UNCONFIRMED' ||
    state.accountStatus === 'PENDING_CLOSURE';

  const handleToggle = async () => {
    if (busy || isRestricted) return;
    setBusy(true);
    setFeedback(null);
    const nextMode = state.mode === 'ON' ? 'OFF' : 'ON';
    try {
      const res = await fetch('/api/discovery/personalization/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: nextMode,
          expectedRevision: state.stateRevision,
          operationId: createOperationId(),
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        data?: PersonalizationState;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.success || !json.data) {
        setFeedback(
          json?.error?.message ?? 'Không thể cập nhật trạng thái cá nhân hóa.',
        );
        return;
      }
      setState(json.data);
      onStateChanged?.(json.data);
      broadcastPersonalizationSync('UPDATED', json.data.stateRevision);
      setFeedback(
        json.data.mode === 'ON'
          ? 'Đã bật cá nhân hóa gợi ý.'
          : 'Đã tắt cá nhân hóa; kết quả trở về xếp hạng công khai.',
      );
    } catch {
      setFeedback('Lỗi kết nối dịch vụ cá nhân hóa.');
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/discovery/personalization/reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: state.stateRevision,
          operationId: createOperationId(),
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        data?: PersonalizationState;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.success || !json.data) {
        setFeedback(
          json?.error?.message ?? 'Không thể xóa hồ sơ cá nhân hóa lúc này.',
        );
        return;
      }
      setState(json.data);
      onStateChanged?.(json.data);
      broadcastPersonalizationSync('RESET', json.data.stateRevision);
      setFeedback('Đã đặt lại hồ sơ cá nhân hóa về 0 tín hiệu.');
    } catch {
      setFeedback('Lỗi kết nối dịch vụ cá nhân hóa.');
    } finally {
      setBusy(false);
    }
  };

  const statusText = !loaded
    ? 'Đang kiểm tra trạng thái cá nhân hóa...'
    : state.status === 'PENDING_CLOSURE'
      ? 'Tài khoản đang chờ xóa — cá nhân hóa đã khóa hoàn toàn'
      : state.status === 'UNCONFIRMED'
        ? 'Không xác nhận được phiên — đang dùng chế độ công khai'
        : state.mode === 'ON'
          ? state.scopeType === 'ACCOUNT'
            ? `Đang bật (Theo tài khoản · lưu 7 ngày · ${state.learnedSummary.signalCount} tín hiệu)`
            : `Đang bật (Tạm thời cho khách · 30 phút nhàn rỗi / 24 giờ · ${state.learnedSummary.signalCount} tín hiệu)`
          : state.status === 'RESET'
            ? 'Đã đặt lại (0 tín hiệu)'
            : state.status === 'EXPIRED'
              ? 'Phiên tạm thời đã hết hạn (Tắt)'
              : 'Chưa bật / Đang tắt (Chế độ công khai)';

  return (
    <section
      aria-label="Kiểm soát cá nhân hóa khám phá"
      data-testid="discovery-personalization-bar"
      className={compact ? styles.personalizationBarCompact : styles.personalizationBar}
    >
      <div className={styles.personalizationInfo}>
        <p className={styles.personalizationScope}>
          Cá nhân hóa khám phá · {state.scopeType}
        </p>
        <p className={styles.personalizationStatus}>{statusText}</p>
        {feedback && <p className={styles.personalizationFeedback}>{feedback}</p>}
      </div>

      <div className={styles.personalizationActions}>
        <button
          type="button"
          data-testid="discovery-personalization-toggle"
          disabled={busy || isRestricted}
          onClick={handleToggle}
          className={state.mode === 'ON' ? styles.btnSecondary : styles.btnPrimary}
        >
          {state.mode === 'ON' ? 'Tắt cá nhân hóa' : 'Bật cá nhân hóa'}
        </button>

        <button
          type="button"
          disabled={busy || isRestricted}
          onClick={handleReset}
          className={styles.btnSecondary}
        >
          Xóa hồ sơ cá nhân hóa
        </button>
      </div>
    </section>
  );
}
