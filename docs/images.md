# Images

Image Studio from the terminal. Use it to make reference pictures for 3D, edit and combine pictures, and remove backgrounds. The results are saved as files, and also kept in your image library as `image:<id>`, which any command that takes a picture accepts.

Paid plans make, edit and combine pictures without limit. A free account has **10 free pictures** in all (generated, edited, combined, and drawn for 3D alike), on the `flash` engine at 1K. They aren't paid from credits. `zetta catalog entitlements` shows how many are left (`images.freeImagesLeft`), and each picture's result says too (`freeImagesLeft`). On a free account:
- With no `--resolution`, 1K is sent. `--resolution 2K`, `4K` or `8K` is refused with `IMAGE_RESOLUTION_REQUIRES_PLAN`, and `--engine pro` with `IMAGE_PRO_MODEL_REQUIRES_PLAN` (exit code 4).
- Once the 10 are used, the commands fail with `FREE_IMAGES_USED` (exit code 4) before anything is sent.
- AI texture maps (`zetta asset texture-map`) need a paid plan.

## Generate

```bash
zetta image generate -p "a red vintage armchair, studio light, plain background" --for-3d --out ./refs
```

| Flag | What it does |
|---|---|
| `-p, --prompt` | What to draw |
| `--for-3d` | A clean, square 1K picture made to be turned into 3D. It sets the aspect ratio, resolution and engine itself, so it can't go with `--engine` |
| `--subject object\|environment` | With `--for-3d`: an object on a plain background (default), or a whole environment |
| `--aspect-ratio 1:1\|16:9\|…` | `9:16`, `2:3`, `3:4`, `4:5`, `1:1`, `5:4`, `4:3`, `3:2`, `16:9`, `21:9` |
| `--resolution 1K\|2K\|4K\|8K` | Free accounts make 1K only. 4K and 8K need the `pro` engine and a paid plan; a 4K picture counts as 2 Pro pictures, an 8K as 10. With `--engine`, a resolution that engine can't make is refused before anything is sent |
| `--engine flash\|pro` | Image engine by name (default: the best your plan allows; `flash` on a free account). Some accounts also have `image-1`, `image-2` …; list them with `zetta catalog engines --images` |
| `--fast` | Prefer the faster engine (an explicit `--engine` wins) |
| `--style <file>` (up to 3) | Style reference pictures |
| `--out <folder>` | Where to save (default: here, or the `download.dir` setting) |
| `--no-download` | Keep the picture in your image library only (also: `zetta config set download.auto false`) |

## Edit

```bash
zetta image edit ./chair.png -p "make it dark green velvet" --out ./refs
zetta image edit image:812 -p "remove the cushion" --for-3d
```

## Combine 2–14 pictures

The pictures can be files, URLs or `image:<id>`, in any mix: at least 2 and at most 14 in all.

```bash
zetta image compose sofa.png lamp.png rug.png -p "a cosy living room with these items" --aspect-ratio 16:9
zetta image compose image:812 image:813 ./logo.png -p "the logo on both mugs"
```

`edit` and `compose` take the same `--aspect-ratio`, `--resolution`, `--engine`, `--for-3d`, `--subject`, `--fast`, `--out` and `--no-download` flags as `generate`.

## Picture tools

The Image Studio's tools, one picture at a time. Each result is a new picture in your image library, saved like
`edit`; `--engine`, `--resolution`, `--out` and `--no-download` work as above.

```bash
zetta image tool cutout ./car.png --target "the red car"                  # one object on a transparent background
zetta image tool select image:812 --action replace --target "the sky" --instruction "a stormy sunset"
zetta image tool select image:812 --action remove --target "the person on the left"
zetta image tool scene image:812 --scene "on a marble kitchen counter, morning light"
zetta image tool effect image:812 --instruction "print the logo on the mug" --graphic ./logo.png
zetta image tool sticker --description "a cartoon fox waving"            # no picture needed
zetta image tool layers image:812 --names cat --names lamp               # one picture per layer
zetta image tool vector ./icon.png
zetta image tool upscale ./texture.png --size 4K                          # 2K, 4K or 8K
zetta image tool reframe image:812 --aspect-ratio 16:9                    # extended, never stretched
```

A layer split comes back as several pictures of one image id; `image:<id>/<n>` (from 0) picks one of them for
another tool. Tools count in pictures as on zetta3d.ai: 1 each (2 at 4K, 10 at 8K), 1 per layer, 5 for a vector picture,
1 / 3 / 10 to upscale to 2K / 4K / 8K. Free accounts spend their 10 free pictures; 4K and 8K need a plan.

`vector` saves two files: a PNG preview, and the picture itself as an `.svg` with its layers and editable text.

## Remove a background

```bash
zetta image remove-bg photo.jpg                   # saves photo-nobg.png next to it
zetta image remove-bg photo.jpg --out clean.png
```

`zetta generate --remove-bg` does this automatically before building a model.

## The image library

Add your own pictures to it with `zetta image import` (PNG, JPEG or WebP, up to 7.5 MB each). It is free on every plan and counts no pictures; each one comes back as `image:<id>`, ready for `image edit`, `image tool`, `generate --image` and the rest. All files are checked before the first is sent.

```bash
zetta image import ./sketch.png --name "Chair sketch"   # → image:<id>
zetta image import ./refs/*.jpg
zetta image list --kind generate --search lamp        # --kind generate, edit or compose
zetta image get 812
zetta image download 812 --out ./refs
zetta image delete 812 --yes
```

## Pictures → 3D

```bash
zetta image generate -p "a brass desk lamp" --for-3d --out ./refs --json     # note the imageId
zetta generate -i image:812 --engine n2.5 --max-credits 100 --out ./models
```
