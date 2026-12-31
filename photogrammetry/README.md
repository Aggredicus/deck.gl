# Field Atlas

Stitch overlapping JPEGs or video frames locally. Choose **Orthophoto** for a detailed map, **Quick preview** for a fast coverage check, or **Full survey** for additional 3D products.

## Start on Windows

1. Install [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) and start it with Linux containers. Use an SSD with room for the original photos, intermediate files and outputs.
2. Extract the ZIP to a writable folder outside OneDrive or any other synced directory. If you cloned the fork, open its `photogrammetry` folder.
3. Double-click **Start-Field-Atlas.cmd**. The initial build downloads the engine and viewer. Do this with internet access before visiting the property.
4. Open [Field Atlas](http://127.0.0.1:8732) on this computer if the browser did not open. Start a test project before going offline.

On Linux or macOS, run `./Start-Field-Atlas.sh` or use Docker Compose v2 directly:

```sh
docker compose up --build -d --wait
```

For an upgrade, stop the old app and keep a backup of `projects/`. Install the new release in the same folder, keeping `projects/` intact. The launcher builds the new image on first start. After setup, use `docker compose up -d --no-build --wait` offline. Use `docker compose down` to stop after processing. Rebuild with the first command after changing the application. The CPU preset caps concurrent ODM workers at six. For larger jobs, check the Docker VM's memory and disk allocation, keep the computer awake and connect power.

## From photos to an orthophoto

1. Choose photos, add a folder or drop files on the window. Keep at least five unique frames with visible overlap. Start with a continuous pass in good light. Add frames across gaps or turns. Name and height are optional planning aids.
2. Check the selected count and thumbnails. Open a photo to inspect focus and use the arrow keys to compare neighbors. Keep enough detail in common when excluding blurry frames.
3. Choose **Orthophoto** for dense reconstruction without a 3D model. Use **Quick preview** for sparse coverage checks or **Full survey** for the mapped cloud, model and surface. Leave resolution on Auto unless you have a specific target. Smaller pixels can cost more time without adding detail.
4. Review the aligned count, roof edges, paths, seams, trees and gaps. Download the full-resolution TIFF or the ZIP. The PNG preview is limited to 2,048 pixels on the longest side. A mapped preview uses Web Mercator with a matching PGW. The original GeoTIFF retains the projected coordinates.
5. For a mapped run, add a WGS84 GeoJSON polygon without holes. Use **Apply boundary to existing map** to clip a copy without reconstructing again. Verify the clipped extent before sharing. Enabling the online basemap sends tile requests to OpenStreetMap.

### If GPS is missing

Start the stitch anyway. The app reads standard EXIF and falls back to DJI XMP coordinates. For a positioned result, use original camera JPEGs with at least three distinct positions, or add the corresponding DJI SRT sidecar with the video. Sharing apps can remove metadata. A height estimate alone cannot establish position or scale.

With insufficient positions, **Orthophoto** and **Quick preview** produce a local TIFF and PNG. Treat these as visual references only. GIS alignment, boundary clipping, metric measurements and full 3D export need a mapped result. Check against independent control points before using mapped results for design.

## Review and alignment

1. Import original JPEGs, MP4, MOV, M4V, AVI, MKV or WebM files. Codec support varies. Include same-name DJI SRT files in the same batch for timed latitude and longitude (matched by relative path or filename stem). Field Atlas samples the sharpest of up to five frames per interval and keeps extracted JPEGs locally. Keep your original recordings. JPEGs must be under 80 MiB and at most 80 megapixels. RAW (`.DNG`) and `.HEIC` files are skipped.
2. Select **Start after a clean import** before choosing files for automatic processing. Warnings pause automatic starts with a clear message so you can review flagged frames first. Filter and sort the gallery by capture time, filename, height or sharpness, and click any thumbnail for the full-size lightbox (`←`/`→` to step, `E` to exclude/include).
3. After **Full survey**, open **3D point cloud**. The preview opens immediately without waiting for slow OpenMVS indexing; if needed, click **Index source views** to link points to source photos. Choose **Find photos** to inspect contributing images, or **Erase** / **Restore** (hold `Shift` + drag to paint with a live radius ring). Brush edits save on disk alongside the run and never modify the original LAZ.
4. Check the coral noise suggestions, set elevation bounds, use undo or redo, and export a cleaned LAZ. The editor samples up to 90,000 points and applies rules to the full LAZ on export.
5. **Check aerial alignment** sends the map extent to USGS for a US aerial overlay using the imagery sources from [Sacred Geometry Garden](https://github.com/Aggredicus/Sacred-Geometry-Garden-Templates). If enough features agree, preview the proposed horizontal shift before creating separate aligned GIS copies. Aligned copies and cleaned LAZ links stay visible across reloads.

## Files

| Product with GPS | Quick preview / Orthophoto | Full survey | Use |
| --- | --- | --- | --- |
| GeoTIFF orthophoto | 4 / 1 cm per pixel targets | 2 cm/px default | Open the original projected raster in QGIS |
| PNG preview + `.pgw` world file | Yes | Yes | Drop directly into Sacred Geometry Garden Templates or QGIS |
| `registration.json` | Yes | Yes | East-up-south metadata for Permaculture Terrain Explorer |
| Dense LAZ | — | Yes | Inspect georeferenced points in CloudCompare |
| Textured GLB | — | Yes | Open in a viewer supporting ODM's GLB extensions |
| DSM GeoTIFF + preview PNG | — | Yes | Map and inspect surface heights |
| Quality report | When available | When available | Inspect reconstruction and camera alignment |

For a detailed Orthophoto, Auto requests 1 cm per pixel subject to source detail. Select 0.5 cm only when supported by the imagery and available memory. Unlocated images use a pixel target of 4,096 along the long edge (2,048 in Quick preview) when the textured surface is available. Larger source renders are kept. The map uses a reprojected preview. Use the GeoTIFF for GIS analysis. A digital surface model includes visible surfaces and cannot reliably show ground hidden by vegetation. A GLB viewer may ignore the model's coordinate offset. Use the LAZ and GeoTIFF as spatial references.

Download files individually or choose **Download all files** for a ZIP with the validated products, `survey.json` and `evidence.json`. The archive excludes original photos and processing logs. Review location data before sharing. Each local `projects/<id>/` folder contains originals, metadata, logs and separate workspaces under `versions/` for new builds. Use **Clean up old builds** to remove archived versions or **Delete survey** in the header to remove a project safely from the UI.

The service is intended for a trusted, single-user computer. Docker publishes it only on loopback. Keep that binding. Use trusted photographs. The UI, viewer and engine run locally without a tile provider, cloud account or public photo upload. Keep the projects directory out of version control.

## Check a first run

Try the [18-photo Brighton Beach dataset](https://github.com/pierotofy/drone_dataset_brighton_beach/tree/master/images) from [ODMData](https://github.com/OpenDroneMap/ODMdata). Use just the JPEGs. The existing model in the sample repository is not an input. Verify the ZIP opens and the GeoTIFF has a projected CRS. Then check a representative flight of your own against known landmarks.

On a memory-constrained computer, put `ATLAS_WORKERS=2` in a file called `.env` alongside `compose.yaml` before starting. Rerun the launcher to apply a change when idle. The app accepts one to six workers, capped by CPU count. Fewer workers can reduce peak memory at a cost in runtime.

If processing stops, expand **Processing log** and check free space and RAM. A stopped or interrupted run can be retried. Retries use fresh workspaces. If the same failure repeats, use a fresh survey after fixing the cause. Download any surviving products from a partial run before retrying. For startup problems use `docker compose logs --tail 100 atlas`. For lightweight checks, see [native testing](PLAN.md#native-testing).

## Implementation

See [build plan and checks](PLAN.md). Field Atlas is a standalone app in this fork. It uses the standalone deck.gl version pinned to the fork's modules/main package and makes no changes to the rendering library. The Docker build checks the npm archive digest. [deck.gl](https://github.com/visgl/deck.gl) uses the MIT license. [OpenDroneMap 3.6.2](https://github.com/OpenDroneMap/ODM/tree/47f41f1f2d09f7c15dff33dd3c15ab29c8a97d45) is an external AGPL-3.0 engine invoked through its CLI. The source package does not redistribute the engine image.
