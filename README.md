# Field Atlas

**[Open the interactive demo](https://aggredicus.github.io/deck.gl/)** · [Run locally](photogrammetry/README.md) · [GitHub Actions](https://github.com/Aggredicus/deck.gl/actions/workflows/field-atlas.yml)

Turn overlapping drone photos or video frames into a georeferenced property map, a dense point cloud and a textured 3D model. Field Atlas runs OpenDroneMap on your computer and uses deck.gl to display the results.

[![Deploy Field Atlas](https://github.com/Aggredicus/deck.gl/actions/workflows/field-atlas.yml/badge.svg?branch=master)](https://github.com/Aggredicus/deck.gl/actions/workflows/field-atlas.yml)

## Try a real flight

The [Brighton Beach demo](https://aggredicus.github.io/deck.gl/) lets you explore the orthophoto, show the 18 camera positions, click a 3D point to see its source photos, brush away noise, export a cleaned PLY sample and calculate grid spacing for a new flight. The public demo has no photo upload. Use the local app for your own property.

[![Brighton Beach orthophoto from 18 drone photographs](photogrammetry/demo/brighton.webp)](https://aggredicus.github.io/deck.gl/)

## Map a property

1. **Plan the grid.** At 32 m above level ground, the Mini 3 preset estimates 6.7 m between exposures and 11.1 m between passes. It assumes a straight-down, uncropped 4:3 frame and 80% front / 75% side overlap. Check clearance and adjust for terrain and canopy height.
2. **Start the local app.** [Download Field Atlas](https://aggredicus.github.io/deck.gl/Field-Atlas.zip), extract the archive and start Docker Desktop. On Windows, open `photogrammetry` and double-click `Start-Field-Atlas.cmd`. The first build needs internet. [Linux, macOS and offline setup](photogrammetry/README.md#start-on-windows).
3. **Import a folder or drop photos and videos.** Include matching DJI SRT files for video GPS. Choose Full survey to inspect points, exclude source frames, rebuild and export a cleaned LAZ. [Review and alignment guide](photogrammetry/README.md#review-and-alignment).

| Mode | Best for | Products |
| --- | --- | --- |
| Quick orthophoto | Checking coverage before leaving the site | GeoTIFF targeting 4 cm/px and a PNG preview |
| Full survey | Design and terrain analysis | GeoTIFF targeting 2 cm/px, dense LAZ, textured GLB, surface GeoTIFF and PNG preview |

The local app also includes the quality report when available. In the example flight all 18 photographs aligned. The full reconstruction produced a 6,635 × 6,044 orthophoto and 1,451,760 points. Actual resolution and processing time depend on the flight and computer. Verify positional accuracy against independent checkpoints before using measurements.

## Project notes

- [Build plan and validation](photogrammetry/PLAN.md)
- [Demo source and deployment](photogrammetry/demo/README.md)
- [Original deck.gl README](DECK-GL.md) and [MIT license](LICENSE). This repository is a fork of [visgl/deck.gl](https://github.com/visgl/deck.gl).
- [OpenDroneMap](https://github.com/OpenDroneMap/ODM) provides local reconstruction. [Brighton Beach photographs](https://github.com/pierotofy/drone_dataset_brighton_beach) © 2017 Piero Toffanin, [BSD 2-Clause](photogrammetry/demo/DATA-LICENSE.txt).
