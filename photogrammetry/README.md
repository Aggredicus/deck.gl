# Field Atlas

Make a georeferenced orthophoto from overlapping photos or video frames at a property. Use **Quick orthophoto** to inspect coverage first, or **Full survey** to produce the map, point cloud, surface and textured model in one run.

## Start on Windows

1. Install [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) and start it with Linux containers. Use an SSD with room for the original photos, intermediate files and outputs.
2. Extract the ZIP to a writable folder outside OneDrive or any other synced directory. If you cloned the fork, open its `photogrammetry` folder.
3. Double-click **Start-Field-Atlas.cmd**. The initial build downloads the engine and viewer. Do this with internet access before visiting the property.
4. Open [Field Atlas](http://127.0.0.1:8732) on this computer if the browser did not open. Start a test project before going offline.

On Linux or macOS, run the following from this directory with Docker Compose v2. These commands also work in PowerShell.

```sh
docker compose up --build -d --wait
```

After setup, use `docker compose up -d --no-build --wait` offline. Use `docker compose down` to stop after processing. Rebuild with the first command after changing the application. The CPU preset caps concurrent ODM workers at six. For larger jobs, check the Docker VM's memory and disk allocation, keep the computer awake and connect power.

## At the property

- Enter a site nickname and confirm the grid calculator settings **before** importing photos. The calculator defaults to 32 m above ground, a [DJI Mini 3](https://www.dji.com/mini-3/specs) in uncropped 4:3 landscape orientation, 82.1° diagonal field of view, 80% front overlap and 75% side overlap.
- Over level ground with the lens straight down, that gives roughly 6.7 m between exposures and 11.1 m between flight lines. At a 2-second interval, keep ground speed around 3.3 m/s or slower for that spacing. Verify your actual image interval and allow margin for turns and missed shots.
- Adjust for rising ground, canopy height and obstacles. Height above takeoff can differ from height above the surface. These are spacing estimates. Independently check safe clearance, site permission and flight authorization. The app never commands the aircraft.
- Include a buffer around the area of interest where permitted. Keep focus and exposure consistent and avoid blurred images. For building sides, add an overlapping oblique pass where safe. A top-down grid alone can leave walls and under-canopy areas incomplete.
- Use **Choose photos or videos** or **Add folder**. Check GPS centers, image counts, warnings and visible gaps. Add more images before starting. At least five unique images and three distinct GPS locations are required by this app. That minimum cannot guarantee a successful alignment. The view shows camera centers, not a measurement of overlap.
- Start processing. Closing the tab leaves the local worker running. Reopen the survey from the menu. After processing, change the selection and rebuild to create a fresh version. Previous files stay on disk.
- Review the aligned count, report and preview. Inspect roads, roofs, tree edges, seams and holes. Check known distances and independent control points before using results for measurements. Consumer GPS, wind and vegetation can shift or distort the map. Pixel size is not survey accuracy. This workflow does not establish legal boundaries or verified elevations.

## Review and alignment

1. Import original JPEGs, MP4, MOV, M4V, AVI, MKV or WebM files. Codec support varies. Include same-name DJI SRT files in the same batch for timed latitude and longitude. Field Atlas samples the sharpest of up to five frames per interval. It keeps the extracted JPEGs locally. Keep your original recordings. There is no preset batch count. JPEGs must be under 80 MiB and at most 80 megapixels. Disk, memory and processing time limit large projects.
2. Select **Start after a successful import** before choosing files for automatic processing. Warnings pause automatic starts. Review missing GPS, duplicates and excluded frames in the gallery.
3. After **Full survey**, open **3D point cloud**. Click a point to see recorded OpenMVS views. Open a thumbnail to inspect the image. Uncheck unwanted photos and choose **Rebuild selected media**. Ambiguous or missing matches have no guessed source.
4. Check the coral noise suggestions, set elevation bounds, erase or restore individual points or spheres, and use undo or redo. The editor samples up to 90,000 points. Brush and filter rules apply to the full LAZ on export and stay in this browser. Check thin structures and treetops before exporting. Cleaning creates a separate LAZ and leaves the original mesh, map and ZIP untouched.
5. GPS and reconstruction determine coordinates and scale. **Check aerial alignment** sends the map extent to USGS for a US aerial overlay using the imagery sources from [Sacred Geometry Garden](https://github.com/Aggredicus/Sacred-Geometry-Garden-Templates). If enough features agree, preview the proposed horizontal shift before making separate GIS copies. Scale and height stay unchanged. The GLB gets a placement offset in JSON. The original GLB remains unchanged. The comparison can fail in changed or featureless areas. It cannot establish satellite lock or survey accuracy.

## Files

| Product | Quick | Full | Use |
| --- | --- | --- | --- |
| GeoTIFF orthophoto | 4 cm/px target | 2 cm/px target | Open the original projected raster in QGIS |
| PNG preview | Yes | Yes | View or share an overview, up to 2,048 px on its longest side |
| Dense LAZ | — | Yes | Inspect georeferenced points in CloudCompare |
| Textured GLB | — | Yes | Open in a viewer supporting ODM's GLB extensions, including Draco when present |
| DSM GeoTIFF | — | Yes | Map surface heights, including buildings and vegetation |
| Quality report | When available | When available | Inspect the reconstruction and camera alignment |

The engine can limit raster resolution based on source imagery. The map uses a reprojected preview. Use the GeoTIFF for GIS analysis. A digital surface model includes visible surfaces and cannot reliably show ground hidden by vegetation. A GLB viewer may ignore the model's coordinate offset. Use the LAZ and GeoTIFF as spatial references.

Download files individually or choose **Download all files** for a ZIP with the validated products and a JSON manifest. The archive excludes original photos and processing logs. Review location data before sharing. Each local `projects/<id>/` folder contains originals, metadata, logs and separate workspaces under `versions/` for new builds. Hard links may share original bytes. Keep a separate untouched SD-card backup. To remove a project, stop the service, confirm the name in `state.json`, and archive or delete only that project directory.

The service is intended for a trusted, single-user computer. Docker publishes it only on loopback. Keep that binding. Use trusted photographs. The UI, viewer and engine run locally without a tile provider, cloud account or public photo upload. Keep the projects directory out of version control.

## Check a first run

Try the [18-photo Brighton Beach dataset](https://github.com/pierotofy/drone_dataset_brighton_beach/tree/master/images) from [ODMData](https://github.com/OpenDroneMap/ODMdata). Use just the JPEGs. The existing model in the sample repository is not an input. Verify the ZIP opens and the GeoTIFF has a projected CRS. Then check a representative flight of your own against known landmarks.

On a memory-constrained computer, put `ATLAS_WORKERS=2` in a file called `.env` alongside `compose.yaml` before starting. Rerun the launcher to apply a change when idle. The app accepts one to six workers, capped by CPU count. Fewer workers can reduce peak memory at a cost in runtime.

If processing stops, expand **Processing log** and check free space and RAM. A stopped or interrupted run can be retried. Retries use fresh workspaces. If the same failure repeats, use a fresh survey after fixing the cause. Download any surviving products from a partial run before retrying. For startup problems use `docker compose logs --tail 100 atlas`. To run the bundled tests after building, use `docker compose run --rm --no-deps --entrypoint python3 atlas /atlas/test_atlas.py`.

## Implementation

See [build plan and checks](PLAN.md). Field Atlas is a standalone app in this fork. It uses the standalone deck.gl version pinned to the fork's modules/main package and makes no changes to the rendering library. The Docker build checks the npm archive digest. [deck.gl](https://github.com/visgl/deck.gl) uses the MIT license. [OpenDroneMap 3.6.2](https://github.com/OpenDroneMap/ODM/tree/47f41f1f2d09f7c15dff33dd3c15ab29c8a97d45) is an external AGPL-3.0 engine invoked through its CLI. The source package does not redistribute the engine image.
