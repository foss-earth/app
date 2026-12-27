import { useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type { ImageDocumentDescription } from "../../imageTabs/imageDocuments";
import { useImageDocuments, useImageView } from "../../imageTabs/useImageTabs";
import type { GlobeAppHandle } from "../createGlobeApp";
import type { PhotoPlacement, PlacedPhoto } from "./globePhotos";

type PhotoApp = Pick<GlobeAppHandle, "photos" | "imageTabs" | "getViewState">;
type Selection = { image: ImageDocumentDescription; placed?: PlacedPhoto };

const coordinate = (value: number | undefined) => value === undefined ? "" : String(Number(value.toFixed(7)));

function Placement({ app, selection, cancel }: { app: PhotoApp; selection: Selection; cancel(): void }) {
  const { image, placed } = selection;
  const previous = placed?.placement;
  const map = app.getViewState();
  const [latitude, setLatitude] = useState(coordinate(previous?.latitudeDeg ?? image.location?.latitudeDeg ?? map?.latDeg));
  const [longitude, setLongitude] = useState(coordinate(previous?.longitudeDeg ?? image.location?.longitudeDeg ?? map?.lonDeg));
  const [heading, setHeading] = useState(String(previous?.headingDeg ?? image.location?.headingDeg ?? 0));
  const [heightReference, setHeightReference] = useState<PhotoPlacement["heightReference"]>(previous?.heightReference ?? "ground");
  const fromMap = () => {
    const view = app.getViewState();
    if (view) { setLatitude(coordinate(view.latDeg)); setLongitude(coordinate(view.lonDeg)); }
  };
  const fromPhoto = () => {
    if (!image.location) return;
    setLatitude(coordinate(image.location.latitudeDeg));
    setLongitude(coordinate(image.location.longitudeDeg));
    if (image.location.headingDeg !== undefined) setHeading(String(image.location.headingDeg));
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (app.photos.place(image, {
      latitudeDeg: Number(latitude), longitudeDeg: Number(longitude), headingDeg: Number(heading),
      pitchDeg: Number(form.get("pitch")), fovDeg: Number(form.get("fov")), heightReference, heightMeters: Number(form.get("height")),
    })) cancel();
  };
  return <form className="foss-earth-add-image__form" onSubmit={submit}>
    <div className="foss-earth-add-image__row">
      <strong className="foss-earth-photo-name">{image.title}</strong>
      <span className="foss-earth-add-image__note">{image.width} × {image.height}</span>
      <button className="foss-earth-choice" type="button" onClick={() => app.imageTabs.openDocument(image)}>Open in tab</button>
    </div>
    <div className="foss-earth-add-image__row">
      <strong>Capture point</strong>
      {image.location && <button className="foss-earth-choice" type="button" onClick={fromPhoto}>Use photo GPS</button>}
      <button className="foss-earth-choice" type="button" onClick={fromMap} disabled={!map}>Use map center</button>
      <details className="foss-earth-add-image__help">
        <summary aria-label="About photo placement">?</summary>
        <p>The tip marks the camera. The square shows the whole photo in the direction it faced. Heading runs clockwise from north. Positive pitch looks up. The angle sets the square’s field of view.</p>
        <p>Use an offset above the current ground or a known height above the WGS84 ellipsoid. An offset follows the terrain as the map loads. GPS altitude and magnetic bearings are ignored.</p>
      </details>
    </div>
    <div className="foss-earth-photo-fields">
      <label>Latitude °<input type="number" step="any" required min={-90} max={90} value={latitude} onChange={e => setLatitude(e.target.value)} /></label>
      <label>Longitude °<input type="number" step="any" required min={-180} max={180} value={longitude} onChange={e => setLongitude(e.target.value)} /></label>
    </div>
    <div className="foss-earth-photo-fields">
      <label>Height (m)<input name="height" type="number" step="any" min={heightReference === "ground" ? 0 : undefined} required key={heightReference} defaultValue={previous?.heightReference === heightReference ? previous.heightMeters : heightReference === "ground" ? 8 : ""} /></label>
      <label>Reference<select value={heightReference} onChange={e => setHeightReference(e.target.value === "ground" ? "ground" : "ellipsoid")}>
        <option value="ground">Above ground</option>
        <option value="ellipsoid">WGS84 ellipsoid</option>
      </select></label>
    </div>
    <div className="foss-earth-photo-fields foss-earth-photo-fields--angles">
      <label>Heading °<input type="number" step="any" required min={0} max={360} value={heading} onChange={e => setHeading(e.target.value)} /></label>
      <label>Pitch °<input name="pitch" type="number" step="any" required min={-90} max={90} defaultValue={previous?.pitchDeg ?? 0} /></label>
      <label>Angle °<input name="fov" type="number" step="any" required min={20} max={120} defaultValue={previous?.fovDeg ?? 60} /></label>
    </div>
    <div className="foss-earth-add-image__row">
      <button type="submit" className="foss-earth-choice foss-earth-photo-primary">{placed ? "Update placement" : "Place on globe"}</button>
      <button type="button" className="foss-earth-choice" onClick={cancel}>Cancel</button>
    </div>
  </form>;
}

export function FlatImages({ app }: { app: PhotoApp }) {
  const { imageTabs: host, photos } = app;
  const documents = useImageDocuments(host);
  const { opening } = useImageView(host);
  const { active, photos: placed, error } = useSyncExternalStore(photos.subscribe, photos.getSnapshot);
  const [address, setAddress] = useState("");
  const [selection, setSelection] = useState<Selection | null>(null);
  const file = useRef<HTMLInputElement | null>(null);
  const choose = async (source: string | File) => {
    const image = await host.inspect(source);
    if (image) setSelection({ image, placed: placed.find(entry => entry.document.assetKey === image.assetKey) });
  };
  const cancel = () => { setSelection(null); setAddress(""); };
  const open = (event: FormEvent) => {
    event.preventDefault();
    if (!opening.busy && address.trim()) void host.openUrl(address).then(opened => { if (opened) setAddress(""); });
  };
  const unplaced = [...documents.documents.values()].filter(document => !documents.placed.has(document.id));
  return <div className="foss-earth-add-image__form">
    {active ? <div className="foss-earth-add-image__row">
      <strong className="foss-earth-photo-name">{active.document.title}</strong>
      <button className="foss-earth-choice" type="button" onClick={photos.fit}>Fit image</button>
      <p className="foss-earth-add-image__note">Drag to pan. Scroll or pinch to zoom. Escape returns to the map.</p>
    </div> : selection ? <Placement app={app} selection={selection} cancel={cancel} /> : <>
      <form className="foss-earth-add-image__form" onSubmit={open}>
        <div className="foss-earth-add-image__row">
          <button className="foss-earth-choice" type="button" disabled={opening.busy} onClick={() => file.current?.click()}>Choose file…</button>
          <input ref={file} type="file" accept="image/jpeg,image/png" hidden onChange={event => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (chosen) void choose(chosen);
          }} />
          <span className="foss-earth-add-image__note">JPEG or PNG</span>
          <details className="foss-earth-add-image__help"><summary aria-label="About flat images">?</summary>
            <p>Open a still, opaque sRGB image at its native resolution. Select an image in each window to compare them.</p>
            <p>A photo’s GPS and true heading can fill in its placement. A local file stays on this device. Placements last until this page reloads.</p>
          </details>
        </div>
        <label>Image URL<input type="text" inputMode="url" spellCheck={false} autoComplete="off" placeholder="https://example.org/photo.jpg"
          aria-label="Image address" value={address} onChange={e => setAddress(e.target.value)} /></label>
        <div className="foss-earth-add-image__row">
          <button className="foss-earth-choice" type="submit" disabled={opening.busy || !address.trim()}>Open in tab</button>
          <button className="foss-earth-choice" type="button" disabled={opening.busy || !address.trim()} onClick={() => void choose(address)}>Place on globe…</button>
        </div>
        {opening.busy && <p className="foss-earth-add-image__note" role="status">Reading image…</p>}
        {opening.error && <p className="foss-earth-add-image__error" role="alert">{opening.error}</p>}
      </form>
      {unplaced.map(image => <div className="foss-earth-add-image__row foss-earth-photo-item" key={image.id}>
        <strong className="foss-earth-photo-name">{image.title}</strong>
        <button className="foss-earth-choice" type="button" onClick={() => setSelection({ image })}>Place on globe…</button>
      </div>)}
      {!!placed.length && <div className="foss-earth-add-image__form">
        <div className="foss-earth-add-image__row"><strong>On the globe</strong><span className="foss-earth-add-image__note">This visit only</span></div>
        {placed.map(item => {
          const { document: image, placement: position, pose } = item;
          const problem = host.error(image.id), ready = pose && host.texture(image.id);
          return <div key={image.id} className="foss-earth-photo-item">
            <button className="foss-earth-photo-show" type="button" title="Show on map" onClick={() => photos.show(image.id)}>
              <strong className="foss-earth-photo-name">{image.title}</strong>
              <span className="foss-earth-add-image__note">{coordinate(position.latitudeDeg)}°, {coordinate(position.longitudeDeg)}°</span>
            </button>
            <div className="foss-earth-add-image__row">
              <button type="button" className="foss-earth-choice" disabled={!ready} onClick={() => photos.enter(image.id)}>Enter</button>
              <button type="button" className="foss-earth-choice" onClick={() => setSelection({ image, placed: item })}>Edit</button>
              <button type="button" className="foss-earth-choice" onClick={() => host.openDocument(image)}>Open in tab</button>
              <button type="button" className="foss-earth-choice" onClick={() => photos.remove(image.id)}>Remove</button>
            </div>
            {problem ? <p className="foss-earth-add-image__error" role="alert">{problem}</p>
              : !ready && <p className="foss-earth-add-image__note" role="status">{pose ? "Loading photo…" : "Waiting for ground height. You can also enter a WGS84 height."}</p>}
          </div>;
        })}
      </div>}
    </>}
    {error && <p role="alert" className="foss-earth-add-image__error">{error}</p>}
  </div>;
}
