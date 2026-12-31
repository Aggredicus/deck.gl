# From a property flight to deliverables

## Development priorities

1. Preserve the shortest path from an original folder to a downloadable orthophoto. Keep flight planning optional. Test first import, partial GPS, stripped metadata, duplicate files, low overlap and recovery after interruption.
2. Add manual ground control for unlocated images. Require independent checkpoints and report residuals before enabling measurements. Never infer scale from the planned flight height.
3. Highlight gaps, misaligned components and weak seams. Link each warning to the source photos and keep exports reproducible from the saved selection.

## Native testing

Run `python3 photogrammetry/test_atlas.py` with GDAL, NumPy, SciPy, Pillow, OpenCV, laspy and lazrs installed. Check changed scripts with `node --input-type=module --check < photogrammetry/static/app.js`. See the [native check workflow](../.github/workflows/atlas-checks.yml) for exact dependencies.

Use the browser to import a batch, toggle a photo, reopen the project and download the TIFF and ZIP. Reuse an existing reconstruction for interface-only edits. For changes to reconstruction or georeferencing, test the Brighton Beach flight with original metadata and a separate copy stripped of location data. Inspect both rasters with `gdalinfo`. Only the positioned result should have a CRS, transform, world file and GIS registration. Verify ZIP contents and preserve originals. Use native tools by default and keep deployment checks separate.

## Build plan

1. **Plan spacing.** Use a pinhole model for a level 4:3 camera looking down. At height H and diagonal field of view D, the ground diagonal is 2 × H × tan(D/2). Multiply by 4/5 and 3/5 for width and length. Apply the unshared fraction to each dimension for line and trigger spacing. Keep the planning height separate from camera geotags.
2. **Check the flight.** Stream JPEGs to one local project. Preserve EXIF, assign safe filenames, reject unreadable input and deduplicate by content. Use deck.gl ScatterplotLayer to display GPS positions. Ask the operator to inspect gaps.
3. **Reconstruct.** Run one OpenDroneMap job at a time. Use sparse geometry for [fast orthophotos](https://docs.opendronemap.org/arguments/fast-orthophoto/). For Orthophoto, reconstruct the dense surface with `--skip-3dmodel`. For a full survey, reconstruct dense geometry and request a surface raster and [binary glTF](https://docs.opendronemap.org/arguments/gltf/). Keep workspaces separate so the quick result remains available.
4. **Inspect.** Check the native raster CRS and transform, read the point count and GLB header, and summarize camera alignment from ODM statistics. Render a bounded Web Mercator preview through deck.gl BitmapLayer. Keep the original raster unchanged.
5. **Deliver.** Stream individual products or an uncompressed ZIP64 with metadata. Keep the survey directory across restarts. Mark interrupted work for explicit retry. Only complete runs offer an all-files ZIP.
6. **Field acceptance.** Fly a representative property with measured checkpoints. Check all photos align, look for gaps and double edges, compare independent distances and horizontal offsets, inspect the LAZ and GLB from multiple angles and record runtime and peak storage. Determine acceptable error for the actual design work before relying on the map.

## Scope

The local app samples videos and reads timed DJI coordinates, preserves the selected input list for each build, and joins LAZ coordinates to unique OpenMVS observations at LAS precision. Density filtering uses robust neighbor distances. Optional US imagery matching requires distributed mutual features and a near-unit scale. Only horizontal offsets can be applied to copies. Independently verify the results in the field. Mesh inspection uses an external viewer.

## Reproduction

The viewer uses the published deck.gl 10.0.0-rc.3 bundle, matching the fork at 9669157d11e554e5ce5a877471681b182eb5022a. The ODM version is 3.6.2. The CPU test used the 18 DJI JPEGs in [Brighton Beach](https://github.com/pierotofy/drone_dataset_brighton_beach) by Piero Toffanin. Only the image directory was imported. No prebuilt surface, map or point cloud was used.

For an independent check, process those JPEGs, inspect the report and open both rasters in QGIS. Inspect the LAZ header and point count with PDAL. Open the GLB in a compatible viewer. Compare the original georeferenced raster with the preview. Alignment and edge cropping can vary between runs. Exact output dimensions, point counts and timings are observations, not regression thresholds.

The test environment ran the extracted Linux image's engine with relocated paths. It did not have a Docker daemon or Windows desktop. Compose configuration validation and engine tests do not replace a first launch on the field computer.
