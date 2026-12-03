'use client';

import { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { POLL_IMAGE_BUCKET } from '@/lib/dashboardPollImage';
import styles from './DashboardPollImage.module.css';

export function DashboardPollImageFrame({ src, alt, className, loading }: {
  src: string | null;
  alt: string;
  className?: string;
  loading?: boolean;
}) {
  return (
    <div className={className ? `${styles.frame} ${className}` : styles.frame}>
      {loading ? <p role="status">첨부 사진 불러오는 중…</p> : src ? (
        <a href={src} target="_blank" rel="noopener noreferrer" aria-label={`${alt} 새 탭에서 보기`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className={styles.image} src={src} alt={alt} />
        </a>
      ) : <p role="status">첨부 사진을 불러오지 못했습니다.</p>}
    </div>
  );
}

export default function DashboardPollImage({ path, alt = '투표 첨부 사진', className }: { path: string; alt?: string; className?: string }) {
  const [result, setResult] = useState<{ src: string } | { src: null } | null>(null);

  useEffect(() => {
    let alive = true;
    let src: string | undefined;
    async function load() {
      try {
        const { data, error } = await supabase.storage.from(POLL_IMAGE_BUCKET).download(path);
        if (!alive) return;
        if (error || !data) {
          setResult({ src: null });
          return;
        }
        src = URL.createObjectURL(data);
        setResult({ src });
      } catch {
        if (alive) setResult({ src: null });
      }
    }
    void load();
    return () => {
      alive = false;
      if (src) URL.revokeObjectURL(src);
    };
  }, [path]);

  return <DashboardPollImageFrame src={result?.src ?? null} alt={alt} className={className} loading={!result} />;
}
