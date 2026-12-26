import { useEffect, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import { BLR, STORIES, type Place } from './lib'
import { TREKS, ZONES, osmPaths } from './savandurga'

maplibregl.setWorkerUrl(workerUrl)

type Pt = [number, number]
type Stop = { id?: string; name: string; lat: number; lon: number; p?: Place }
type Leg = { pts: Pt[]; km: number; hours?: number; from: number }
type Route = { legs: Leg[]; pts: Pt[]; cum: number[]; total: number; road: boolean }

const story = (id: string) => STORIES.find(s => s[0] === id)![3]
const JOURNEYS: [string, string, string[]][] = [
  ['circuit', 'Grand Karnataka Circuit', ['blr','mysuru-palace','bandipur','abbey-falls','belur','kudremukh','agumbe','jog-falls','om-beach','badami','hampi','blr']],
  ['western-ghats', 'Western Ghats', story('western-ghats')],
  ['ancient', 'Ancient Heritage', story('ancient')],
  ['coast', 'Coast', story('coast')],
  ['mysuru', 'Royal Mysuru', story('mysuru')],
]

const gap = (a: Pt, b: Pt) => {
  const r = Math.PI / 180, x = Math.sin((b[1]-a[1])*r/2)**2 + Math.cos(a[1]*r)*Math.cos(b[1]*r)*Math.sin((b[0]-a[0])*r/2)**2
  return 12742 * Math.asin(Math.sqrt(x)) }

function build(parts: { pts: Pt[]; km?: number; hours?: number }[], road: boolean): Route {
  const pts: Pt[] = [], cum: number[] = [], legs: Leg[] = []
  let total = 0
  for (const part of parts) {
    const from = total
    for (const p of part.pts) { if (pts.length) total += gap(pts[pts.length-1], p); pts.push(p); cum.push(total) }
    legs.push({ pts: part.pts, from, km: total - from, hours: part.hours })
  }
  return { legs, pts, cum, total, road }
}

/** Position at distance d (km) along the route. */
function at(r: Route, d: number): Pt {
  let lo = 0, hi = r.cum.length - 1
  while (hi - lo > 1) { const m = (lo+hi) >> 1; r.cum[m] < d ? lo = m : hi = m }
  const f = Math.min(1, Math.max(0, (d - r.cum[lo]) / ((r.cum[hi] - r.cum[lo]) || 1)))
  return [r.pts[lo][0] + (r.pts[hi][0]-r.pts[lo][0])*f, r.pts[lo][1] + (r.pts[hi][1]-r.pts[lo][1])*f]
}

const straight = (s: Stop[]) => build(s.slice(1).map((b, i) => ({ pts: [[s[i].lon, s[i].lat], [b.lon, b.lat]] as Pt[] })), false)

async function byRoad(s: Stop[], signal: AbortSignal) {
  const res = await fetch('https://router.project-osrm.org/route/v1/driving/' + s.map(x => x.lon+','+x.lat).join(';') + '?overview=false&steps=true&geometries=geojson', { signal })
  const j = await res.json()
  return build(j.routes[0].legs.map((l: any) => ({ pts: l.steps.flatMap((x: any) => x.geometry.coordinates), hours: l.duration / 3600 })), true)
}

/** Ground height in metres along the route, read from the same open terrain tiles the map uses. */
async function heights(r: Route, z = 10, n = 240) {
  const tiles = new Map<string, Promise<ImageData>>()
  const tile = (x: number, y: number) => {
    const k = x + '/' + y
    if (!tiles.has(k)) tiles.set(k, new Promise((ok, no) => {
      const img = new Image(); img.crossOrigin = 'anonymous'; img.onerror = no
      img.onload = () => { const c = document.createElement('canvas'); c.width = c.height = 256; const g = c.getContext('2d')!; g.drawImage(img, 0, 0); ok(g.getImageData(0, 0, 256, 256)) }
      img.src = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${k}.png`
    }))
    return tiles.get(k)!
  }
  return Promise.all(Array.from({ length: n }, async (_, i) => {
    const [lon, lat] = at(r, r.total * i / (n-1)), s = 2 ** z, a = lat * Math.PI / 180
    const x = (lon + 180) / 360 * s, y = (1 - Math.log(Math.tan(a) + 1/Math.cos(a)) / Math.PI) / 2 * s
    const t = await tile(Math.floor(x), Math.floor(y))
    const o = (Math.floor((y % 1)*256)*256 + Math.floor((x % 1)*256)) * 4
    return t.data[o]*256 + t.data[o+1] + t.data[o+2]/256 - 32768
  }))
}

const esri = (s: string) => `https://server.arcgisonline.com/ArcGIS/rest/services/${s}/MapServer/tile/{z}/{y}/{x}`
const line = (pts: Pt[]) => ({ type: 'Feature' as const, properties: {}, geometry: { type: 'LineString' as const, coordinates: pts } })
const fmt = (k: number) => k < 10 ? k.toFixed(2) + ' km' : Math.round(k) + ' km'

/** Cut a trail into stages at the given fractions of its length. */
function trail(pts: Pt[], way: [string, number][]) {
  const whole = build([{ pts }], false)
  const cuts = way.map(w => w[1] * whole.total)
  const route = build(cuts.slice(1).map((to, i) => ({ pts: [at(whole, cuts[i]), ...pts.filter((_, k) => whole.cum[k] > cuts[i] && whole.cum[k] < to), at(whole, to)] })), false)
  const stops: Stop[] = way.map(([name, f]) => { const [lon, lat] = at(whole, f * whole.total); return { name, lon, lat } })
  return { route, stops }
}

const bounds = (pts: Pt[]) => pts.reduce((b, p) => b.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]))
type Cam = 'follow' | 'orbit' | 'overview'

export default function Journeys({ all, id }: { all: Place[]; id?: string }) {
  const trek = id ? TREKS[id] : undefined
  const j: [string, string, string[]] = trek ? [id!, trek.name, []] : JOURNEYS.find(x => x[0] === id) || JOURNEYS[0]
  const places: Stop[] = j[2].map(i => { if (i === 'blr') return { name: 'Bengaluru', ...BLR }; const p = all.find(x => x.id === i)!; return { id: p.id, name: p.name, lat: p.lat, lon: p.lon, p } })
  const first = () => trek ? trail(trek.line, trek.way) : { route: straight(places), stops: places }

  const el = useRef<HTMLDivElement>(null), map = useRef<maplibregl.Map|null>(null)
  const me = useRef<maplibregl.Marker|null>(null), d = useRef(0), bearing = useRef(0)
  const [ready, setReady] = useState(false), [noMap, setNoMap] = useState(false)
  const [{ route, stops }, setTrip] = useState(first)
  const [paths, setPaths] = useState<Pt[][]>([]), [mapped, setMapped] = useState(false)
  const [zoom, setZoom] = useState(0), [layers, setLayers] = useState(true)
  const [loading, setLoading] = useState(true)
  const [ele, setEle] = useState<number[]|null|'off'>(null)
  const [pos, setPos] = useState(0), [play, setPlay] = useState(false), [speed, setSpeed] = useState(1), [cam, setCam] = useState<Cam>('follow')

  useEffect(() => {
    let m: maplibregl.Map
    try {
      m = new maplibregl.Map({ container: el.current!, center: [76.2, 14.3], zoom: 6, maxPitch: 75, attributionControl: { compact: true },
        style: { version: 8, sources: {
          sat: { type: 'raster', tiles: [esri('World_Imagery')], tileSize: 256, maxzoom: 18, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics · Paths © OpenStreetMap contributors' },
          dem: { type: 'raster-dem', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, maxzoom: 13, attribution: 'Terrain: Mapzen / AWS Terrain Tiles' } },
          layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#24463a' } }, { id: 'sat', type: 'raster', source: 'sat' }],
          terrain: { source: 'dem', exaggeration: 1.5 } } })
    } catch { setNoMap(true); return }
    map.current = m
    m.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right')
    m.on('style.load', () => {
      const empty = { type: 'FeatureCollection' as const, features: [] }
      m.addSource('zones', { type: 'geojson', data: empty })
      const tint: any = ['match', ['get', 'kind'], 'permit', '#2be39c', 'restrict', '#ff5247', 'shadow', '#ffb930', '#3db8ff']
      m.addLayer({ id: 'zfill', type: 'fill', source: 'zones', paint: { 'fill-color': tint, 'fill-opacity': .12 } })
      m.addLayer({ id: 'zline', type: 'line', source: 'zones', paint: { 'line-color': tint, 'line-width': 2 } })
      m.addSource('paths', { type: 'geojson', data: empty })
      m.addLayer({ id: 'paths', type: 'line', source: 'paths', paint: { 'line-color': '#fff', 'line-width': 1.8, 'line-dasharray': [2, 2] } })
      for (const [k, color, width] of [['all', '#ffffff', 3], ['done', '#ffb020', 5]] as const) {
        m.addSource(k, { type: 'geojson', data: empty })
        m.addLayer({ id: k, type: 'line', source: k, paint: { 'line-color': color, 'line-width': width }, layout: { 'line-cap': 'round', 'line-join': 'round' } })
      }
      setReady(true)
    })
    return () => { map.current = null; m.remove() }
  }, [])

  useEffect(() => {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 12000)
    let live = true
    d.current = 0; setPos(0); setPlay(false); setEle(null); setTrip(first()); setLoading(true); setPaths([]); setMapped(false); setZoom(0)
    const find = trek
      ? osmPaths(trek, stop.signal).then(o => {
          if (live) { setPaths(o.all); setMapped(!!o.route) }
          return o.route ? trail(o.route, [['Base camp', 0], ['Lower slope', 1/3], ['Upper slope', 2/3], [trek.peak + ' top', 1]]) : first()
        }).catch(first)
      : byRoad(places, stop.signal).then(route => ({ route, stops: places })).catch(first)
    find.then(t => {
      if (!live) return
      setTrip(t); setLoading(false)
      heights(t.route, trek ? 14 : 10).then(h => live && setEle(h)).catch(() => live && setEle('off'))
    })
    return () => { live = false; clearTimeout(timer); stop.abort() }
  }, [j[0]])

  const legAt = (x: number) => route.legs.reduce((n, l, i) => l.from <= x ? i : n, 0)
  const seek = (km: number) => { d.current = Math.min(route.total, Math.max(0, km)); setPos(d.current) }
  const overview = () => map.current?.fitBounds(bounds(route.pts), { padding: 50, pitch: trek ? 55 : 0, bearing: 0, duration: 1500 })

  useEffect(() => {
    const m = map.current; if (!m || !ready) return
    ;(m.getSource('zones') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection', features: trek && layers ? ZONES : [] })
    ;(m.getSource('paths') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection', features: paths.map(line) })
  }, [paths, layers, trek, ready])

  // route lines and numbered stop markers
  useEffect(() => {
    const m = map.current; if (!m || !ready) return
    ;(m.getSource('all') as maplibregl.GeoJSONSource).setData(line(route.pts))
    const marks = stops.slice(0, j[0] === 'circuit' ? -1 : undefined).map((s, i) => {
      const n = document.createElement('button'); n.className = 'stopmark'; n.textContent = i ? String(i) : 'S'; n.title = s.name
      n.onclick = () => stage(Math.min(i, route.legs.length - 1))
      if (trek) { n.className = 'waymark'; n.textContent = s.name }
      return new maplibregl.Marker({ element: n }).setLngLat([s.lon, s.lat]).addTo(m)
    })
    const dot = document.createElement('div'); dot.className = 'traveller'
    me.current = new maplibregl.Marker({ element: dot }).setLngLat(route.pts[0]).addTo(m)
    overview()
    return () => { marks.forEach(x => x.remove()); me.current?.remove() }
  }, [route, ready])

  // move the traveller and the camera
  const paint = () => {
    const m = map.current; if (!m || !ready) return
    const here = at(route, d.current)
    me.current?.setLngLat(here)
    let n = 0; while (n < route.cum.length && route.cum[n] < d.current) n++
    ;(m.getSource('done') as maplibregl.GeoJSONSource).setData(line([...route.pts.slice(0, Math.max(1, n)), here]))
  }
  useEffect(paint, [pos, route, ready])

  useEffect(() => {
    if (!play) return
    let raf = 0, last = performance.now(), shown = 0
    const tick = (now: number) => {
      const dt = Math.min(.05, (now - last) / 1000); last = now
      const leg = route.legs[legAt(d.current)]
      d.current = Math.min(route.total, d.current + (trek ? route.total / 60 : Math.max(leg.km, 5) / 14) * speed * dt)
      const m = map.current, here = at(route, d.current)
      if (m && cam !== 'overview') {
        const ahead = at(route, Math.min(route.total, d.current + (trek ? .15 : 6)))
        const want = cam === 'orbit' ? bearing.current + 6*dt : Math.atan2((ahead[0]-here[0])*Math.cos(here[1]*Math.PI/180), ahead[1]-here[1]) * 180/Math.PI
        bearing.current += (((want - bearing.current) % 360 + 540) % 360 - 180) * Math.min(1, dt*1.5)
        m.jumpTo({ center: here, zoom: (trek ? (cam === 'orbit' ? 15.6 : 16.6) : cam === 'orbit' ? 10.5 : 11.2) + zoom, pitch: trek ? 68 : 65, bearing: bearing.current })
      }
      paint()
      if (now - shown > 100 || d.current >= route.total) { shown = now; setPos(d.current) }
      if (d.current >= route.total) { setPlay(false); return }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [play, speed, cam, zoom, route, ready])

  function stage(i: number) {
    const l = route.legs[i]; setPlay(false); seek(l.from + .001)
    map.current?.fitBounds(bounds(l.pts), { padding: 70, pitch: 55, duration: 1500 })
  }

  const cur = legAt(pos + .01)
  const next = stops[cur + 1]
  const h = Array.isArray(ele) ? ele : null
  const hNow = h ? h[Math.round(pos / (route.total || 1) * (h.length - 1))] : null
  const top = h ? Math.max(...h) : 0, low = h ? Math.min(...h) : 0

  return <div className="flex flex-col-reverse md:flex-row md:h-[calc(100dvh-3.5rem)]">
    <aside className="md:w-96 shrink-0 overflow-y-auto bg-ivory p-3">
      <h1 className="text-3xl font-bold text-forest">Journeys</h1>
      <div className="my-2 flex flex-wrap gap-1">{[...JOURNEYS, ...Object.entries(TREKS).map(([k, t]) => [k, t.name] as const)].map(([k, n]) => <a key={k} href={'#/journeys/' + k} className={'chip ' + (k === j[0] ? 'on' : '')}>{n}</a>)}</div>
      <p className="text-xs text-earth">{route.legs.length} stages · {fmt(route.total)} {trek ? 'on foot, one way' : route.road ? 'by road' : 'in straight lines'}{loading ? (trek ? ' · looking for mapped paths…' : ' · finding roads…') : ''}</p>
      {trek ? <><p className="mb-1 rounded-lg border border-gold bg-white p-2 text-xs">{mapped ? 'Path as mapped in OpenStreetMap. It has not been checked on the ground or approved.' : 'Demonstration line from the EcoGuard story map. It is not a real trail.'} Do not navigate with it. Zones and sample points are illustrative.</p>
        <label className="mb-2 flex gap-2 text-xs"><input type="checkbox" checked={layers} onChange={e => setLayers(e.target.checked)}/> EcoGuard zones: green permitted, red restricted, amber signal shadow, blue LoRa</label></>
      : <p className="mb-2 text-xs">{route.road ? 'Road lines and drive times are OSRM car estimates without traffic. A stage is one leg, not necessarily one day.' : 'Lines show the order of stops, not roads.'} For a trek trail, pick Savandurga.</p>}
      {route.legs.map((l, i) => { const to = stops[i+1], t = to.p?.trek; return <div key={i} className={'mb-1 rounded-xl p-2 ' + (i === cur ? 'bg-forest text-ivory' : 'bg-white')}>
        <button onClick={() => stage(i)} className="block w-full text-left cursor-pointer">
          <span className="text-[11px] text-gold">Stage {i+1}</span><b className="block text-sm">{stops[i].name} → {to.name}</b>
          <span className="text-xs opacity-75">{fmt(l.km)}{l.hours ? ` · about ${l.hours.toFixed(1)} h drive` : ''}</span></button>
        {i === cur && <div className="mt-1 text-xs">{to.p && <p className="opacity-90">{to.p.intro}</p>}
          {t && <p className="mt-1"><b>Trek:</b> {t.capacity ? t.capacity + ' a day. ' : ''}{t.restrictions || 'Check permits before you go.'}</p>}
          {to.id && <a className="underline" href={'#/map/' + to.id}>Open full profile</a>}</div>}
      </div> })}
    </aside>
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="relative h-[55vh] md:h-auto md:flex-1">
        <div ref={el} style={{ position: 'absolute', inset: 0 }}/>
        {noMap && <p role="status" className="absolute inset-x-2 top-2 rounded-lg bg-white p-2 text-xs">The 3D map could not start (WebGL is unavailable). The stage list still works.</p>}
        <div className="absolute left-2 top-2 flex gap-2 rounded-xl bg-forest/90 p-2 text-ivory text-xs">
          <div><span className="block text-gold">Covered</span><b>{fmt(pos)} / {fmt(route.total)}</b></div>
          <div><span className="block text-gold">Ground height</span><b>{hNow == null ? '—' : Math.round(hNow) + ' m'}</b></div>
          <div><span className="block text-gold">Next stop</span><b>{next.name} · {fmt(Math.max(0, route.legs[cur].from + route.legs[cur].km - pos))}</b></div>
        </div>
      </div>
      <div className="bg-forest p-2 text-ivory">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button className="btn !bg-gold" onClick={() => { if (pos >= route.total) seek(0); setPlay(!play) }}>{play ? '❚❚ Pause' : '▶ Fly the route'}</button>
          {[.5, 1, 2, 4].map(s => <button key={s} aria-pressed={speed === s} onClick={() => setSpeed(s)} className={'rounded-full px-2 py-1 cursor-pointer ' + (speed === s ? 'bg-gold' : '')}>{s}×</button>)}
          <span className="ml-auto flex gap-1"><button aria-label="Camera further" onClick={() => setZoom(z => Math.max(-2, z - .5))} className="rounded-full border border-gold px-2 cursor-pointer">−</button><button aria-label="Camera closer" onClick={() => setZoom(z => Math.min(1.5, z + .5))} className="rounded-full border border-gold px-2 cursor-pointer">+</button>{(['follow', 'orbit', 'overview'] as Cam[]).map(c => <button key={c} aria-pressed={cam === c} onClick={() => { setCam(c); if (c === 'overview') overview() }} className={'rounded-full px-2 py-1 capitalize cursor-pointer ' + (cam === c ? 'bg-gold' : '')}>{c}</button>)}</span>
        </div>
        {h ? <svg viewBox={`0 0 ${h.length-1} 60`} preserveAspectRatio="none" className="mt-2 h-16 w-full cursor-pointer" role="img" aria-label={`Elevation profile, highest point about ${Math.round(top)} metres`}
            onClick={e => { const b = e.currentTarget.getBoundingClientRect(); seek((e.clientX - b.left) / b.width * route.total) }}>
            <path d={'M0,60' + h.map((v, i) => `L${i},${58 - (v - low) / (top - low || 1) * 54}`).join('') + `L${h.length-1},60Z`} fill="#b8944f" opacity=".75"/>
            <line x1={pos / route.total * (h.length-1)} x2={pos / route.total * (h.length-1)} y1="0" y2="60" stroke="#fff" strokeWidth="2" vectorEffect="non-scaling-stroke"/>
          </svg>
          : <input type="range" min={0} max={route.total} step="any" value={pos} onChange={e => seek(+e.target.value)} aria-label="Position on route" className="mt-2 w-full"/>}
        <p className="text-[11px] opacity-70">{h ? `Elevation profile from open terrain tiles, approximate. Lowest about ${Math.round(low)} m, highest about ${Math.round(top)} m. Click to jump.` : ele === 'off' ? 'Elevation profile unavailable.' : 'Loading elevation…'}</p>
      </div>
    </div>
  </div>
}
