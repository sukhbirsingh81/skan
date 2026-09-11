<script lang="ts">
  import { onMount } from 'svelte';
  import type { ScenarioOutput, TracePoint, Vec3 } from './types';
  export let output: ScenarioOutput;
  export let point: TracePoint | null;
  let element: HTMLDivElement;
  let status = 'Loading Cesium…';
  let viewer: any = null,
    C: any,
    frame: any,
    drone: any,
    rendered: ScenarioOutput | null = null;
  let disposed = false;
  const base = 'https://cdn.jsdelivr.net/npm/cesium@1.147.0/Build/Cesium/';
  function position(v: Vec3) {
    return C.Matrix4.multiplyByPoint(frame, new C.Cartesian3(...v), new C.Cartesian3());
  }
  function render(data: ScenarioOutput) {
    viewer.entities.removeAll();
    for (const [x, y, z, X, Y, Z] of data.request.buildings)
      viewer.entities.add({
        position: position([(x + X) / 2, (y + Y) / 2, (z + Z) / 2]),
        orientation: C.Quaternion.fromRotationMatrix(C.Matrix4.getMatrix3(frame, new C.Matrix3())),
        box: {
          dimensions: new C.Cartesian3(X - x, Y - y, Z - z),
          material: C.Color.fromCssColorString('#617c8e').withAlpha(0.85),
          outline: true,
          outlineColor: C.Color.fromCssColorString('#9ab7c8'),
        },
      });
    viewer.entities.add({
      polyline: {
        positions: data.reference.map((s) => position(s.state.position)),
        width: 3,
        material: C.Color.fromCssColorString('#6ce4c4'),
      },
    });
    viewer.entities.add({
      polyline: {
        positions: data.trace.map((s) => position(s.position)),
        width: 2,
        material: C.Color.fromCssColorString('#ffba7b'),
      },
    });
    drone = viewer.entities.add({
      position: position(data.request.start),
      point: {
        pixelSize: 10,
        color: C.Color.WHITE,
        outlineColor: C.Color.fromCssColorString('#ffba7b'),
        outlineWidth: 3,
      },
    });
    const mid = data.request.start.map((v, i) => (v + data.request.goal[i]) / 2) as Vec3;
    viewer.camera.lookAt(
      position(mid),
      new C.HeadingPitchRange(0.5, -0.7, Math.max(70, data.route.distance * 2)),
    );
    viewer.camera.lookAtTransform(C.Matrix4.IDENTITY);
    rendered = data;
  }
  onMount(() => {
    (async () => {
      try {
        const win = window as any;
        if (!win.Cesium) {
          win.CESIUM_BASE_URL = base;
          const css = document.createElement('link');
          css.rel = 'stylesheet';
          css.href = base + 'Widgets/widgets.css';
          document.head.appendChild(css);
          await new Promise<void>((resolve, reject) => {
            const script = document.createElement('script');
            script.src = base + 'Cesium.js';
            script.onload = () => resolve();
            script.onerror = () => reject(new Error('Cesium CDN unavailable'));
            document.head.appendChild(script);
          });
        }
        if (disposed) return;
        C = win.Cesium;
        viewer = new C.Viewer(element, {
          baseLayer: false,
          terrainProvider: new C.EllipsoidTerrainProvider(),
          geocoder: false,
          baseLayerPicker: false,
          timeline: false,
          animation: false,
          homeButton: false,
          sceneModePicker: false,
          navigationHelpButton: false,
          fullscreenButton: false,
          infoBox: false,
          selectionIndicator: false,
        });
        viewer.scene.globe.baseColor = C.Color.fromCssColorString('#1b2d3b');
        frame = C.Transforms.eastNorthUpToFixedFrame(
          C.Cartesian3.fromDegrees(11.576124, 48.137154, 520),
        );
        render(output);
        status = '';
      } catch (error) {
        status = error instanceof Error ? error.message : '3D viewer failed to load';
      }
    })();
    return () => {
      disposed = true;
      viewer?.destroy();
    };
  });
  $: if (viewer && output !== rendered) render(output);
  $: if (viewer && drone && point) drone.position = position(point.position);
</script>

<div class="globe" bind:this={element}></div>
{#if status}<div class="globe-status" role="status">
    {status}<small>The local view works offline. Globe mode needs the Cesium CDN.</small>
  </div>{/if}
<div class="globe-note">
  Illustrative Munich anchor · procedural buildings · ellipsoid, no live terrain
</div>
