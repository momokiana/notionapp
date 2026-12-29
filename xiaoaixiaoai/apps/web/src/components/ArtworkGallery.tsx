import { useEffect, useRef, useState } from "react";
import { MEDIA_LIMITS } from "@xiaoaixiaoai/protocol";
import { type GalleryImage, formatBytes, imagePath, imageQuote, type ImageQuote } from "../../../../packages/protocol/src/artwork-view.ts";
import { ChevronLeft, ChevronRight, Download, Image as ImageIcon, Loader2, X, ZoomIn, ZoomOut } from "lucide-react";

type Access = { server: string; token: string };
type Props = Access & { images: GalleryImage[]; onQuote?: (selection: ImageQuote) => void };

/** Only fetch near the viewport. Object URLs belong to the exact URL and
 * viewer, and are revoked on scroll-out, session replacement and logout. */
function usePhoto({ server, token }: Access, image: GalleryImage, visible: boolean) {
  const uri = server.replace(/\/+$/, "") + imagePath(image);
  const [attempt, reload] = useState(0);
  const [photo, set] = useState<{ uri: string; token: string; attempt: number; url?: string }>();
  useEffect(() => {
    if (!visible || !token) { set(undefined); return; }
    const ac = new AbortController();
    let created: string | undefined;
    fetch(uri, { signal: ac.signal, cache: "no-store", redirect: "error",
      headers: { Authorization: "Bearer " + token } })
      .then(res => {
        if (!res.ok) throw Error();
        return res.blob();
      }).then(blob => {
        if (ac.signal.aborted) return;
        if (!blob.size || !MEDIA_LIMITS.mimes.some(m => m === blob.type) || (image.mime && blob.type !== image.mime)) throw Error();
        created = URL.createObjectURL(blob);
        set({ uri, token, attempt, url: created });
      }).catch(() => { if (!ac.signal.aborted) set({ uri, token, attempt }); });
    return () => {
      ac.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [uri, token, attempt, visible, image.mime]);
  const entry = visible && photo?.uri === uri && photo.token === token && photo.attempt === attempt ? photo : undefined;
  return { url: entry?.url, failed: !!entry && !entry.url, retry: () => reload(n => n + 1),
    invalid: () => set({ uri, token, attempt }) };
}

function Thumb({ image, access, single, index, open }: {
  image: GalleryImage; access: Access; single: boolean; index: number; open: () => void;
}) {
  const element = useRef<HTMLButtonElement>(null);
  const [visible, show] = useState(false);
  useEffect(() => {
    if (!element.current || typeof IntersectionObserver === "undefined") { show(true); return; }
    const observer = new IntersectionObserver(([row]) => show(!!row?.isIntersecting), { rootMargin: "160px" });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  const { url, failed, retry, invalid } = usePhoto(access, image, visible);
  return (
    <button ref={element} type="button" className={single ? "artwork-card single" : "artwork-card"}
      onClick={failed ? retry : open} title={(failed ? "重试 " : "查看大图 ") + image.name}>
      <div className="artwork-media">
        {url ? <img src={url} alt={image.name} onError={invalid} /> :
          <div className="artwork-placeholder">{failed ? <><ImageIcon size={20} />点按重试</> : <Loader2 size={18} className="spin" />}</div>}
      </div>
      <div className="artwork-meta">
        {!single && <span>图 {index + 1}</span>}
        <span className="artwork-name">{image.name}</span>
        {image.bytes && <span className="artwork-size">{formatBytes(image.bytes)}</span>}
      </div>
    </button>
  );
}

export function ArtworkGallery(props: Props) {
  if (!props.images.length) return null;
  return <Gallery key={JSON.stringify([props.server, props.images.map(imagePath)])} {...props} />;
}

function Gallery({ images, onQuote, ...access }: Props) {
  const [index, select] = useState<number>();
  const single = images.length === 1;
  const current = index !== undefined ? images[index] : undefined;
  return <>
    <div className={single ? "artwork-grid single" : "artwork-grid"}>
      {images.map((image, i) => <Thumb key={imagePath(image)} image={image} access={access}
        single={single} index={i} open={() => select(i)} />)}
    </div>
    {current && index !== undefined && <Lightbox access={access} image={current} key={imagePath(current)}
      count={images.length} index={index} onQuote={onQuote} close={() => select(undefined)}
      step={d => select(Math.min(images.length - 1, Math.max(0, index + d)))} />}
  </>;
}

/** Native modal layer works in the workbench's shadow root too. */
function Lightbox({ access, image, count, index, onQuote, close, step }: {
  access: Access; image: GalleryImage; index: number; count: number; onQuote?: Props["onQuote"];
  close: () => void; step: (delta: number) => void;
}) {
  const element = useRef<HTMLDialogElement>(null);
  const [zoom, enlarge] = useState(false);
  const { url, failed, retry, invalid } = usePhoto(access, image, true);
  const quote = imageQuote(image, index);
  useEffect(() => {
    const dialog = element.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={element} className="lightbox-backdrop" aria-label="图片预览"
    onClick={e => { if (e.target === e.currentTarget) close(); }}
    onCancel={close} onKeyDown={e => {
      if (e.key === "ArrowLeft") step(-1);
      if (e.key === "ArrowRight") step(1);
    }}>
    <div className="lightbox-panel">
      <div className="lightbox-head">
        <strong title={image.name}>{image.name}</strong>
        <span>{index + 1} / {count}{image.bytes && " · " + formatBytes(image.bytes)}</span>
        <button type="button" className="lightbox-nav" onClick={close} aria-label="关闭预览"><X size={17} /></button>
      </div>
      <div className="lightbox-stage">
        {count > 1 && <button type="button" className="lightbox-nav" disabled={index === 0}
          onClick={() => step(-1)} aria-label="上一张"><ChevronLeft size={20} /></button>}
        <div className={"lightbox-canvas" + (zoom ? " enlarged" : "")}>
          {url ? <img src={url} alt={image.name} onError={invalid} onClick={() => enlarge(!zoom)} /> :
            failed ? <button type="button" className="icon-btn" onClick={retry}>暂时看不到图片 · 重试</button> :
              <Loader2 size={26} className="spin" />}
        </div>
        {count > 1 && <button type="button" className="lightbox-nav" disabled={index === count - 1}
          onClick={() => step(1)} aria-label="下一张"><ChevronRight size={20} /></button>}
      </div>
      <div className="lightbox-actions">
        {url && <>
          <button type="button" className="icon-btn" onClick={() => enlarge(!zoom)}>
            {zoom ? <ZoomOut size={15} /> : <ZoomIn size={15} />}{zoom ? "适应窗口" : "放大"}
          </button>
          <a href={url} download={image.name} className="icon-btn"><Download size={15} />保存原图</a>
          {quote && onQuote && <button type="button" className="icon-btn primary"
            onClick={() => { close(); onQuote(quote); }}>引用这张</button>}
        </>}
      </div>
    </div>
  </dialog>;
}
