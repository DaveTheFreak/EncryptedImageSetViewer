# EncryptedImageSetViewer
An offline, browser-based app that lets you lock a collection of photos into a single password-protected file and view them again anytime running locally.

# Installation & Start
[Download](https://github.com/DaveTheFreak/EncryptedImageSetViewer/releases) the latest Release version zip file, extract, start "Start.bat".
Note: Script blockers etc. may have to be de-activated for the app to work.

# Supported Browsers & File Formats
Chromium based Browsers, Edge (only tested on Win11).
JPEG XL, HEIC, AVIF, JPEG, PNG

# Functionality
<img width="3839" height="2042" alt="Preview_EncryptedImageSetViewer" src="https://github.com/user-attachments/assets/e4ffb26a-7922-4094-b104-0a39d08ec1ca" />

**1. Encrypt image sets**
Load multiple images and encrypt them as a set using "Argon2id + XChaCha20-Poly1305" encryption.
Optionally they can be encrypted as JPEG XL, either lossy or lossless (up to 5K if the browser only supports 32 bits).
Reorder your images, choose your thumbnail image, name your set and password-protect it.

**2. Manage your sets**
Edit your sets by reordering files, switching the thumbnail, converting to JPEG XL etc.
Export a set to either the original pictures (no data lost) or to lossless png files.

**3. View your sets**
Fast caching and browser based decoding will let you view your images quickly (may differ based on hardware and the file-format used).
Use one of three effects to "pimp" your image: chromatic aberration, vignetting, dark-color de-banding.
Use fullscreen-mode to fully appreciate your images.
Quickly switch between sets while the last picture per set gets saved.

**4. Save your settings**
The last viewed images and sets information will be saved via the browser; not the actual images.
Settings will also be saved like for the effects (fx -> to change, right click on them), the sorting etc.
