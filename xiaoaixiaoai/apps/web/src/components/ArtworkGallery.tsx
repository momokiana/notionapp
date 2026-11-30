import { useEffect, useState } from "react";
import type { ArtworkImage } from "@xiaoaixiaoai/protocol";
import { ChevronLeft, ChevronRight, Download, Image as ImageIcon, Loader2, X } from "lucide-react";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function useAuthedBlobUrl(server: string, token: string, mediaId: string): { url: string | null; failed: boolean } {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    let created: string | null = null;
    setUrl(null);
    setFailed(false);
    const ac = new AbortController();
    fetch(`${server}/v1/media/${encodeURIComponent(mediaId)}`, {
      signal: ac.signal,
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        if (!alive) return;
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch(() => {
        if (alive && !ac.signal.aborted) setFailed(true);
      });

    return () => {
      alive = false;
      ac.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [server, token, mediaId]);

  return { url, failed };
}

function ArtworkThumb({
  image,
  server,
  token,
  single,
  onOpen,
}: {
  image: ArtworkImage;
  server: string;
  token: string;
  single: boolean;
  onOpen: (blobUrl: string | null) => void;
}) {
  const { url, failed } = useAuthedBlobUrl(server, token, image.id);

  return (
    <button
      type="button"
      className={`artwork-card ${single ? "single" : ""}`}
      onClick={() => onOpen(url)}
      title={`查看大图 ${image.name}`}
    >
      <div className="artwork-media">
        {url ? (
          <img src={url} alt={image.name} />
        ) : failed ? (
          <div className="artwork-placeholder">
            <ImageIcon size={20} />
            <span>加载失败</span>
          </div>
        ) : (
          <div className="artwork-placeholder">
            <Loader2 size={18} className="spin" />
          </div>
        )}
      </div>
      <div className="artwork-meta">
        <span className="artwork-name">{image.name}</span>
        <span className="artwork-size">{formatBytes(image.bytes)}</span>
      </div>
    </button>
  );
}

export function ArtworkGallery({
  images,
  server,
  token,
}: {
  images: ArtworkImage[];
  server: string;
  token: string;
}) {
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const current = activeIdx !== null ? images[activeIdx] : undefined;
  const { url: activeUrl } = useAuthedBlobUrl(server, token, current?.id ?? "__none__");

  useEffect(() => {
    if (activeIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveIdx(null);
      else if (e.key === "ArrowLeft") setActiveIdx((i) => (i !== null && i > 0 ? i - 1 : i));
      else if (e.key === "ArrowRight") setActiveIdx((i) => (i !== null && i < images.length - 1 ? i + 1 : i));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeIdx, images.length]);

  if (!images.length) return null;
  const single = images.length === 1;

  return (
    <>
      <div className={`artwork-grid ${single ? "single" : ""}`}>
        {images.map((img, idx) => (
          <ArtworkThumb
            key={img.id}
            image={img}
            server={server}
            token={token}
            single={single}
            onOpen={() => setActiveIdx(idx)}
          />
        ))}
      </div>

      {current && (
        <div className="lightbox-backdrop" onClick={() => setActiveIdx(null)}>
          <div className="lightbox-panel" onClick={(e) => e.stopPropagation()}>
            <div className="lightbox-head">
              <div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{current.name}</div>
                <div style={{ fontSize: 12, color: "rgba(255,255,255,0.68)" }}>
                  {formatBytes(current.bytes)}
                  {images.length > 1 && activeIdx !== null ? ` · ${activeIdx + 1} / ${images.length}` : ""}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {activeUrl && (
                  <a
                    href={activeUrl}
                    download={current.name}
                    className="icon-btn primary"
                    style={{ textDecoration: "none" }}
                  >
                    <Download size={14} /> 下载原图
                  </a>
                )}
                <button type="button" className="icon-btn" onClick={() => setActiveIdx(null)} title="关闭">
                  <X size={15} />
                </button>
              </div>
            </div>
            <div className="lightbox-stage">
              {images.length > 1 && activeIdx !== null && (
                <button
                  type="button"
                  className="lightbox-nav"
                  disabled={activeIdx === 0}
                  onClick={() => setActiveIdx((i) => (i !== null && i > 0 ? i - 1 : i))}
                  title="上一张"
                >
                  <ChevronLeft size={20} />
                </button>
              )}
              {activeUrl ? (
                <img src={activeUrl} alt={current.name} className="lightbox-img" />
              ) : (
                <Loader2 size={28} style={{ color: "#fff" }} />
              )}
              {images.length > 1 && activeIdx !== null && (
                <button
                  type="button"
                  className="lightbox-nav"
                  disabled={activeIdx >= images.length - 1}
                  onClick={() => setActiveIdx((i) => (i !== null && i < images.length - 1 ? i + 1 : i))}
                  title="下一张"
                >
                  <ChevronRight size={20} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
