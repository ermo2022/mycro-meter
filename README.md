# Mycrometer

Mycrometer is a browser-based PWA for measuring distances in microscope images. Images and measurements stay on the device; there is no upload service.

Try the [latest hosted version on GitHub Pages](https://ermo2022.github.io/mycro-meter/).

## Features

- Open PNG, JPEG, WebP, and TIFF images. TIFF files are decoded locally and the first page is used.
- Image imports are limited to 100 MiB and 40 megapixels; session CSV imports are limited to 10 MiB and 10,000 measurements.
- Calibrate against a known scale-bar length in micrometres, millimetres, or nanometres.
- Save named calibration presets for mounted-camera setups, apply them to newly loaded images, rename or replace presets, and delete them when no longer needed. Presets are stored only in this browser profile and origin.
- Detect contrast-based object contours and fit minimum-area rotated rectangles to record width, height, and orientation.
- Click an object in measure mode to detect a single editable box near that point, or drag to draw a manual box.
- Summarize spore length, width, and Q with mean ± sample SD and D1–D9 percentile ranges, including the number of boxes used.
- After calibration, draw manual measurement boxes and refine their rotation and dimensions.
- Zoom, pan, undo, remove individual measurements, clear the list, and export measurements as CSV.
- Optionally crop images at native resolution while preserving calibration and measurements, or resample before calibration and measurement by at most 1.5x. Crops use lossless PNG encoding.
- After successful calibration, automatically save images, calibration, editable geometry, and CSV data together in IndexedDB. Reopen them from **Saved projects** without selecting the image again; each session and set shows its estimated storage size.
- Export/import individual sessions or named multi-image sets as uncompressed ZIP projects containing readable JSON, CSV, and PNG files. Legacy session CSV imports remain supported.
- Combine calibrated measurements from multiple images in a measurement set, with pooled statistics, unit conversion, and a combined CSV export.
- Attach supporting files such as field photos and identification keys to a measurement set; they remain separate from measurements and travel with set ZIP exports.
- Install as a PWA and use the app shell offline after the first online visit.
- Switch the interface between English and Dutch; the selected language is remembered on this device.

## Use

1. Select **Open image** and choose a microscope image. Use **Replace image** to switch files or **Unload** to clear the current image, calibration, and measurements.
2. The calibration tool is selected automatically. Click both ends of a known scale bar; pan and zoom remain available to reach it.
3. Enter its real-world length and unit, then choose **Set scale**. Recalibration preserves measurements and updates their physical values from the original pixel geometry. Alternatively, open **Image scale** to choose a saved calibration preset. Enter a name and choose **Save preset** to reuse the current calibration. **Rename** changes only the selected preset's name; **Save preset** updates its stored calibration. Applying a preset recalibrates the current image without clearing measurements.
4. In **Measure object** mode, click an object to detect a single box around it. The detector searches near the click, tries dark and bright foregrounds automatically, and expands its temporary crop when needed. There are no persistent detection areas or candidate lists. Drag instead of clicking to draw a manual box.
5. Refine the initial box's edges or corners and rotate it with the round handle, then choose **Accept dimensions**. The box is only a draft until accepted: **Cancel**, Escape, or closing the editor removes it without adding a measurement. After acceptance, measure mode stays active for the next object. Use the select tool to edit a saved box on the image, or click a measurement in the list. Canceling an existing measurement edit preserves the saved measurement. Closing the editor leaves the previously active tool selected. Length is always the longer box dimension; axes are swapped automatically when needed, so Q is always at least 1 in measurements, summaries, and exports. Clear measurements explicitly when finished, or load a new image to reset the workspace. On touch screens, the box editor uses larger handles and touch targets. Pinch to zoom or drag away from the handles to pan when refining small boxes.
6. Once you set a valid calibration, the image and accepted measurement changes save locally automatically; check the save status beneath the export controls. Opening or cropping an image does not save it before calibration. Uncalibrated ZIP imports also remain temporary until calibrated. Use **Saved projects** to reopen a session after refreshing or closing the app. Each session and set displays an estimated size for its PNG images and serialized metadata/CSV; browser database overhead, compression, and deduplication are not reflected. **Export CSV** remains available for spreadsheet values. Without an active set, the bottom **Export session** button downloads a ZIP containing the current image, calibration, geometry, and CSV. Once a set contains images, the primary bottom action becomes **Export set**, downloading the entire set under its name; **Export current session** remains available beneath it to download only the current image and its data. **Import project** restores session/set ZIPs, or accepts legacy session CSVs together with their images.

After adding a measured image to a set, expand **Attachments** and choose **Add files** to include supporting photos, PDFs, or other files. Files are stored locally with the set, not analyzed as measurements, and included in exported set ZIPs. PNG, JPEG, GIF, WebP, and PDF files can be opened in the browser; other files can be downloaded. Removing an attachment removes it from the set. Sets support up to 100 attachments, and the 128 MiB project limit includes images, attachments, and ZIP metadata. The section shows file sizes and estimated storage usage and quota for this site when available; these estimates do not guarantee that a save will succeed. Older projects can still be imported; projects with attachments require this newer app version.

When refining a saved measurement, **Delete** removes that measurement and closes the editor. **Cancel** remains a separate action and discards only the pending edits, leaving the saved measurement unchanged. Delete is not available for new draft boxes or the golden reference.

Controls appear as their prerequisites become available: loading an image reveals calibration, pan/zoom, and cropping; calibration reveals detection, measuring, and session export; accepted measurements reveal editing, values-only CSV export, and set creation. Spore summaries appear only for calibrated box measurements. Imported uncalibrated measurements remain visible in pixels, and an existing set remains accessible for reopening and exporting even without a calibrated current image. Opening images and saved projects, importing projects, and changing language remain available throughout.

On phones, **More** contains project, image, language, and detection-settings actions. The bottom workflow bar opens a closable panel for scale, measurements, or results and exports; its available buttons follow the current image and calibration. Opening **Image scale** shows its preset controls immediately, and they stay open after applying a preset. **Auto-detect** immediately starts reference selection and closes any open panel so the reference can be selected on the image. Accepting the reference keeps the image visible while matching runs, with a progress banner and spinner; the bottom button reads **Detecting…** until it finishes. Once matching finishes, **Include tentative recoveries** and **Review detections** appear below the image, so you can review and accept candidates without opening settings. The controls show the direct-plus-split match count, the available tentative count, and the total to review (including the reference and any selected tentative recoveries). **More → Detection settings** remains available for detection adjustments and CSV export. Crop controls dock below the image instead of covering the crop preview, and their bottom-bar button hides or shows them while cropping.

On desktop, **Image scale** and **Results** buttons toggle their sidebar sections, which are hidden initially. Scale controls open directly without an extra Edit/Close toggle. Auto-detection and measurements remain visible once calibration is available, regardless of which section is open.

On phones, toolbar status messages omit secondary text after a colon or middle dot. Longer primary messages wrap instead of being clipped; desktop retains the full status.

Mycological summaries wrap between dimensions and comma- or semicolon-separated groups, keeping individual ranges and values together. On phones, **Results** fills the screen above the workflow bar, with independently scrolling details and export controls that remain visible.

The crop icon beside **Fit view** opens a preview with a draggable crop and exact pixel fields. Draw a selection, drag its edges or corners to resize it, or drag inside to reposition it. Handles also support arrow keys (Shift for 10-pixel steps). The crop must include all existing measurements, including rotated box corners. When calibrated or containing measurements, cropping preserves pixel scale, calibration and measurements; their coordinates are shifted to the cropped image. A detection reference and its candidates are cleared. Before calibration and measurements, a reduction factor from 1 to 1.5 is also available; resampling changes image detail even though PNG encoding is lossless. Rounded output dimensions use uniform scaling to avoid stretching, clipping at most a fractional pixel at the output edge. Applying a crop creates a new image record; the original saved image and any existing set snapshots are unchanged. The new record is saved automatically only if calibrated; add it to a set explicitly if desired.

Calibration is required before detection, measurement changes, or current-session export. A calibrated session can be exported before any measurements are recorded. The ZIP format also supports importing older uncalibrated sessions. Calibration applies to all measurements for the current image. Loading a new image requires a new calibration. Imported sessions with a saved scale restore it automatically; sessions without one retain their measurements but require calibration before continuing.

Local saves belong to the current browser profile and site address. Private browsing, clearing site data, browser eviction, or storage limits can remove or prevent saves. Export ZIP backups for portability and long-term retention; no images are uploaded. Projects are limited to 100 images and 128 MiB (including expanded contents on import), with PNG files up to 128 MiB. Imported PNGs are checked against metadata and decoded before saving. Unsupported or malformed projects are rejected; imports receive new IDs rather than overwriting existing projects.

ZIP projects contain `project_manifest.json` and one `items/item_001/` directory per image, each with `metadata.json`, `measurements.csv`, and `image.png`. Set projects also contain a combined top-level `measurements.csv`. Ordinary archive, image, and text tools can recover these files without Mycrometer. ZIP downloads use the browser's normal download destination.

All CSV exports open a **Save As** dialog to choose a folder and filename in supported browsers, such as desktop Chrome and Edge, over HTTPS or localhost. The browser can remember the last export folder. Canceling the dialog does not download anything. On mobile and browsers without this capability, exports use the browser's normal download behavior; its download settings determine the destination.

Object detection uses local adaptive thresholding and contour bounds, with no roundness or aspect-ratio assumptions. It works best when objects contrast with their surroundings. Dark and bright foregrounds are tested automatically. **Detection settings** provides a contrast-sensitivity slider. **Expert mode** reveals the size unit and minimum/maximum width and height inputs. Defaults are 8/12 sensitivity, a minimum side of sqrt(50) source pixels, and a maximum side of 10% of the image width (at least twice the minimum side for small images). These pixel dimensions are converted through the calibration and rounded up to whole numbers in the displayed unit. Unit conversions and manually entered dimensions are also rounded up (manual entries when leaving the field), so changing units can increase the resulting pixel-area limits, especially with coarse units. Width times height is converted to source-image pixels squared, with a hard minimum of 50 px² to exclude noise; the maximum must be at least the effective minimum. Area limits apply to detected contour area, not the rotated box's area. The best target is chosen before applying size limits, so a rejected object is not replaced by a larger contrast halo. Settings affect future clicks only; existing measurements, manual boxes, and editor resizing are unchanged. Touching objects may merge into one box; review the active draft and use a manual box for missed objects.

Click detection prefers a contour containing the click and tolerates clicks up to four source-image pixels outside a contour. It returns at most one box and does not substitute a distant object when none matches. Large objects trigger an expanding search crop; objects cut off by the image boundary can produce partial boxes. The first detection loads OpenCV locally in the browser and may take longer than subsequent clicks. Detection quality depends on local contrast; always review the box before accepting it.

**Auto-detect** lets you select and refine a golden reference without recording a measurement. The × close icon ends the auto-detect session and discards its reference, candidates, review drafts, and tentative-recovery selection. Recorded measurements and matching settings are preserved when closing this flow. Loading or unloading an image also clears pending auto-detect state. Its **Outline matching** sliders update actual detected contours after a short pause: **Smoothing** sets Gaussian sigma as a percentage of the reference's short side (0 disables body smoothing), **Boundary sensitivity** admits weaker contrast, and **Size tolerance** controls allowed contour-area variation around the reference body. Defaults are 2%, 5/10, and 45%. Reference and candidate body outlines use the same smoothing scale; appearance histograms retain their original fixed smoothing. Gold marks the reference, green marks direct matches, and blue marks watershed matches. **Show rejected outlines** adds dashed coral contours, limited to 500 contours of at least 10% of the reference area to avoid noise overload. The reset icon restores defaults. Tuning is temporary, does not change the original image or saved measurements, and does not impose circular shapes. Smoothing may suppress ornamentation but is not guaranteed to isolate the spore body accurately; review boundaries before recording dimensions.

Two experimental options beside the sliders default to on, following review on the difficult Pluteus image. **Contrast-relative matching** can retain candidates rejected only by absolute brightness: it compares 32-bin histograms normalized between each patch's 5th and 95th grayscale percentiles, requiring sufficient contrast while preserving area and aspect-ratio checks. **Recover incomplete rims** also examines the polarity-independent edge mask. A low-area contour may survive when its convex-hull area passes the current size tolerance and a 50 source-pixel squared floor, its aspect ratio matches, and at least 70% of the hull perimeter lies within 4% of the reference's short side (at least two source pixels) of the actual contour. The hull is only an area/support estimate, never a replacement outline or measurement. Normal matches take priority; overlapping recoveries are suppressed at rotated-box IoU of 0.5. Additional proposals use dashed pink outlines and a separate **Tentative recoveries** count. Reset enables both options. These defaults are not a guarantee of accuracy on other images or species; the heuristics can add background candidates and do not fix a poorly segmented reference. Review each proposal.

Reference outlines are searched in a padded, rotated image patch: each side gains 20% of the box's short side (at least four pixels). The search compares dark/bright Otsu, adaptive, and edge contours using the current smoothing and boundary sensitivity. It prefers centre-containing contours with dimensions close to the marked box, penalizes background extensions and concavity, and rejects contours touching the search boundary. No ellipse is imposed and no convex hull replaces the detected outline. If no suitable contextual contour exists, the original tight-box extraction remains the fallback. Padding never changes the selected box dimensions, Q, image pixels, or recorded measurements; appearance histograms still sample only the tight box. A contextual outline may extend slightly outside the gold box, so inspect it before relying on matching.

**Export detections CSV** exports the current auto-detected boxes as a separate image-record CSV with calibrated dimensions, source-pixel coordinates, orientation, and image metadata, without changing saved measurements. **Review detections** opens a tiled grid of individual spore crops before anything is recorded: select a tile to highlight its box, remove incorrect candidates, or resize/rotate a box. The selected golden reference appears as the first tile and is included in the CSV export. **Accept** adds only the remaining reviewed candidates to the editable measurement list; cancel discards review changes. Recording preserves existing measurements and skips candidates with rotated-box IoU of at least 0.5 against an existing box or another addition, so repeated recording does not add duplicates. **Include tentative recoveries** is off by default; enable it only after reviewing the pink candidates. Rejected outlines are not included in the exported or reviewed matches. Recorded boxes remain editable; changing matching settings never removes them. A measurement set's existing snapshot still requires **Update image in set** after recording.

**Detection preview** opens a phone-friendly dialog with an image overview for choosing a sample area and separate original, dark-object, and light-object views. The preview uses the same adaptive threshold and morphology as the initial click-detection crop, around the last clicked point (or image centre). Colored contours mark regions that pass the current size limits; the original view distinguishes dark-object and light-object contours. **Gap closing** selects a 3×3, 5×5, or 7×7 kernel; the smallest setting preserves the existing elliptical kernel, while stronger square kernels bridge wider gaps but can join nearby objects. The selected strength applies to both preview and future detections. Moving **Detection sensitivity** right includes weaker contrast; moving it left keeps stronger contrast only. White pixels in the masks are foreground candidates, not guaranteed object selections: size filters and the expanding search still apply during actual detection. The dialog supports touch, keyboard area selection, Escape, and focus containment, and can be opened before calibration.

The sample-area image supports zoom buttons, mouse-wheel zoom, drag-to-pan, and two-finger pinch zoom on touchscreens. Tap or click without dragging to select an area; the selection remains in source-image pixels regardless of display zoom. **Fit image** resets the overview. Zooming and panning do not change the detection crop size or accepted measurements.

The preview's **Noise reduction** selector offers **Current smoothing** (the original 3 x 3 Gaussian filter), **Median** (3 x 3), and **Edge-preserving** (a bilateral filter). The selected filter updates both dark/light masks and future detections; the original image and accepted measurements are unchanged. These are alternative filters, not cumulative steps. Filtering can shift detected boundaries, so review each proposed measurement. Filter, gap-closing, and recovery settings last for the current page session.

**Recover nearby objects**, enabled by default in the preview, allows a missed click to select a size-valid contour between 4 and 16 source-image pixels from the point. Direct-click selection is preferred. Nearby alternatives are ranked by distance, and recovery declines when the next candidate is less than 4 pixels farther away. A recovered proposal is labelled **Nearby object selected** in the editor and still requires explicit acceptance. Disable recovery to retain the original four-pixel click tolerance. Size limits are never bypassed, and a rejected direct target is not replaced by a larger enclosing halo.

In the overview, length and width use the major and minor box axes. Q is length divided by width. Mean ± SD uses sample standard deviation (`n - 1`); for `N = 1`, SD is shown as not applicable. D1–D9 is the linearly interpolated 10th–90th percentile range, with observed extremes outside that range in parentheses. N counts the box measurements used in the spore summary.

Use the settings button beside the mycological summary above the image or in the set to choose 10–90 (default) or 5–95 percentiles, or mean ± 1 or 2 sample standard deviations. The selected statistic applies to length, width, and Q in both summaries. The full format includes N and observed extremes outside the percentile range in parentheses, or the observed minimum–maximum in square brackets for mean ± SD; simplified format omits N and extremes. Me (median length × median width) and Qe (median Q) remain visible. Choose up to one (default) or two decimal places; trailing zeros are omitted. SD is unavailable for a single box. Settings are remembered in this browser profile and affect only these summaries, not the overview tables, measurements, or exports.

## Multi-Image Sets

1. Load and calibrate an image, then record its measurements as usual.
2. Choose **Add image to set** in the Measurement set section before replacing or unloading the image.
3. Load the next image, calibrate it independently, record its measurements, and choose **Add image to set** again.
4. Review the set-wide length, width, Q, and mycological summary. **Set unit** converts all physical dimensions to a common unit using each image's saved calibration. Statistics pool individual boxes, not image averages; N counts boxes across the saved images.
5. Choose **Export set CSV** to export every measurement with its source image name and image ID. Distance measurements are included in the CSV and total count, but not the box size/Q summary.

Adding an image saves a snapshot of its measurements and calibration. After editing or recalibrating the current image, choose **Update image in set** to replace that snapshot without duplicating it. Loading or unloading an image, clearing its measurements, or importing another session does not change saved snapshots. Remove individual images from the set or choose **Clear set** to discard the set explicitly. Reopening an image as a new load creates a separate set entry, even if the filename is the same.

Sets and their image snapshots save automatically in IndexedDB. Give a set a name, use **New set** to begin another without deleting the previous set, and reopen saved sets from the **Sets** tab in **Saved projects**. Click an image within a set to reopen its saved snapshot. **Export set** bundles every snapshot with its PNG image, calibration, editable geometry, and combined CSV; **Import project** restores the whole set. **Export set CSV** still provides spreadsheet values only. **Clear set** deletes the active saved set but keeps individual sessions. Deleting a session does not remove its snapshot from a saved set.

## Development

For the source-module map, data flow, coordinate rules, and persistence model, see [Architecture and Software Design](ARCHITECTURE.md).

UI translations live in `src/locales/`. To add a language, copy `en.json` to a new file named with its language code, translate its messages and status templates, and set its native `languageName`. Locale JSON files are discovered automatically and bundled for offline use; missing entries fall back to English.

DM Sans and DM Mono are bundled locally under the SIL Open Font License 1.1; see `public/font-licenses.txt` for the copyright notices and license.

Install dependencies and run the local development server:

```sh
npm install
npm run dev
```

Create and preview a production build:

```sh
npm run build
npm run preview
```

Run the geometry, export, image-processing, IndexedDB/ZIP round-trip, locale, and offline tuning tests with `npm test`. The Node test suite uses TypeScript transpilation and lightweight browser/OpenCV fixtures; it does not replace visual testing in a browser.

For a production verification, run `npm run build`, then `npm run preview` and test the app through the preview URL. The development server does not register the service worker. After the first successful preview visit, reload and test offline behavior in the browser.

### Custom OpenCV.js

The app loads the checked-in, single-file `vendor/opencv.js` only when image analysis first needs it. After the first online visit, reload while online so the service worker controls the page, then run detection once to cache OpenCV for offline use. `public/opencv-inventory.json` lists the APIs detected in the TypeScript app and OpenCV-using Node tests and tuning script, and is included in release archives. The production build verifies that the inventory, build recipe, and binary still match. The full `@techstark/opencv-js` package supplies TypeScript declarations; its runtime is not shipped to the browser. OpenCV license notices are in `public/opencv-licenses.txt`.

With Node/npm dependencies installed and Python 3, CMake, and Git available, run `bash build-opencv.bash` to verify the current API inventory, build-recipe fingerprint, and binary hash. If verification fails, the script installs/activates Emscripten 4.0.17 and checks out OpenCV tag 5.0.0 under `extern/`, then rebuilds and runs validation, tests, and the production build. It stops on failure and retains the printed temporary build directory for diagnosis; successful builds remove only that temporary directory.

Alternatively, to rebuild manually, install Emscripten 4.0.17 and check out OpenCV at commit `40738fb16ceddb5fb3fea747585f7ce6abb0605b` (tag 5.0.0). Activate Emscripten, then run:

```sh
export OPENCV_SOURCE=/path/to/opencv
export OPENCV_BUILD_DIR=/path/to/a/dedicated/opencv-build
npm run build:opencv
npm test
npm run build
```

Commit both `vendor/opencv.js` and `public/opencv-inventory.json` after rebuilding. Normal builds do not need the OpenCV source or compiler. The inventory scanner follows typed OpenCV values in the app and `cv` variables and their aliases in the Node scripts; use literal property accesses and keep OpenCV parameters named `cv` in those scripts. Dynamic access, destructuring, and casting a typed OpenCV value to `any` or `unknown` are rejected because they could hide required bindings. New bindings must exist in the pinned core/imgproc whitelist or be explicitly classified as handwritten helpers in the build script.

### Offline Spore Tuning Diagnostics

Extract exported set ZIPs into `measurements/<set-name>/`, preserving each manifest and the item directories containing PNG images and metadata. Accepted boxes are treated as verified single-spore positives regardless of whether they were click-detected, resized, or drawn manually. Unmarked objects are not assumed to be negatives.

An optional `measurements/evaluation.json` records dataset-owner exclusions and stress-case sets with reasons. The supplied profile excludes poor-quality Pluteus items 1 and 2, retaining only item 3. Lactarius remains included as a difficult spiny-spore stress case. Reports show both overall scores including stress cases and standard-set scores without them; excluded images are listed explicitly and never deleted. The current scope contains 78 verified spores in 13 images, including six Lactarius spores. Independent export folders without a profile include every image by default.

```sh
npm run tune:spores
npm run tune:spores -- --stages
npm run tune:spores -- --compare-preprocessing --stages
npm run tune:spores -- --input measurements --output tuning-results --features-only
```

The default offline run uses the same OpenCV pixel-processing core as reference-based Auto-detect but retains the original combined-mask pipeline as its historical baseline, trying every marked spore as the golden reference. Browser Auto-detect now uses illumination-corrected adaptive candidates. The offline run writes `tuning-results/report.md` and `report.json` without changing images, measurements, or detector defaults. The output directory must be outside the input dataset. PNG decoding uses the offline-only `pngjs` development dependency, and images are decoded one at a time. No server or browser is needed. `--features-only` skips the slower full-image baseline.

Reports include source-pixel boxes, extracted histograms and Otsu contour-area estimates, within-image ordered reference/target feature differences, current-gate coverage, per-image/per-set recovery, and leave-one-set-out positive-feature diagnostics. Baseline recovery uses one-to-one rotated-box IoU of at least 0.5; the chosen reference and overlapping labels are excluded from the targets. Recall is averaged over references, then images, then sets. The JSON retains all proposed matches and recovered annotation IDs for later review.

The initial five sets contain 89 verified spores in 15 images. Their current set-balanced baseline recall is approximately 20.2%; Q/histogram gates accept 78.2% of labeled-patch pairs, and the direct-area band contains 42.6% of extracted-area ratios. Feature-gate coverage is not full-detector recall, and extracted areas are not ground-truth segmentation masks. Offline patch rotation and downsampling can differ slightly from browser Canvas interpolation.

Use `--stages` for actual pipeline traces. Generated-blob coverage is 98.7%, after frame rejection 70.0%, after area filtering 46.3%, after separate-box geometry 33.5%, after segment-area filtering 32.2%, after histogram filtering 23.7%, and after Q filtering 20.2% (set-balanced). Early stages allow blobs containing marked centers; geometry onward requires one-to-one box IoU >= 0.5. The JSON records each target's first missing stage and relevant contour events. The report distinguishes malformed giant blobs from well-localized boxes rejected by area limits or routed to watershed without producing segments. This is diagnostic instrumentation only; thresholds and detection decisions are unchanged. Stage attribution follows histogram then Q; Q-only survival is also reported separately.

Use `--compare-preprocessing --stages` to compare the original combined mask, edges alone, and adaptive thresholding alone, each with and without illumination correction. Results go to `tuning-results/preprocessing/comparison.md` and `comparison.json`, with individual variant reports and PNG review sheets. Candidate-only illumination correction subtracts a broad Gaussian background estimate (sigma equal to reference length, estimated at reduced resolution), offset by 128; original-pixel reference features and candidate histograms remain unchanged. Area, Q, and histogram limits are identical in all variants. The browser uses the corrected-adaptive variant; this changes reference-based Auto-detect only, not click detection or saved measurements.

The comparison reports recovered/lost annotation comparisons and additional unreviewed proposals relative to baseline. Review sheets show extra proposals, deduplicated approximately across references, with identifiers linked to JSON additions. Boxes overlapping known annotations are labelled separately from unmarked proposals. Unreviewed proposals are not necessarily false positives, and baseline detections also require review; these exports cannot certify precision without exhaustive region annotations or explicit true/false-positive review. Do not choose a preprocessing default solely by positive recall.

The positive-only percentiles are diagnostic, not recommended defaults: widening gates can admit debris, and unmatched detections cannot establish precision without review. Larger sets are valuable if they add independent images/specimens, species, lighting, magnifications, touching spores, and difficult or missed examples. Hold entire sets/specimens out of tuning rather than randomly splitting boxes from one image. To tune precision/recall or threshold/watershed parameters reliably, also review proposed detections as true/false positives or exhaustively mark designated regions. Adding more boxes from the same few images alone does not solve generalization.

## Install on a phone

Publish the production build (`npm run build`) to a URL served over HTTPS. The development server is not installable as a standalone offline PWA because the service worker is registered only in production builds.

On Android, open the HTTPS URL in Chrome and choose **Install app** or **Add to Home screen** from the browser menu. On iPhone, open it in Safari, tap **Share**, then choose **Add to Home Screen**. Open the installed app once while online so its app shell and assets can be cached for offline use.
