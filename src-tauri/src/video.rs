//! Makes videos smaller before they are sent, with Windows' own video tools (the ones behind the
//! Photos app), which use the graphics card where they can. Nothing leaves the computer for this.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

/// How to stop each conversion that is running, by the id the UI gave it. `None` is one that has
/// been asked to stop before it had begun.
#[derive(Default)]
pub struct Running(Mutex<HashMap<String, Job>>);

enum Job {
    Starting,
    #[cfg(windows)]
    Working(windows_future::IAsyncActionWithProgress<f64>),
    Cancelled,
}

const CANCELLED: &str = "cancelled";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    /// As it is seen, so a video filmed upright is higher than it is wide.
    width: u32,
    height: u32,
    duration_ms: u64,
    size: u64,
}

#[derive(Serialize)]
pub struct Shrunk {
    path: PathBuf,
    size: u64,
}

#[derive(Clone, Serialize)]
struct Progress<'a> {
    id: &'a str,
    percent: f64,
}

fn folder(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(|e| e.to_string())?.join("smaller-videos"))
}

/// Removes what an earlier run left behind, for example when the app was closed while sending.
pub fn clean_up(app: &AppHandle) {
    if let Ok(dir) = folder(app) {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// The ids name folders, so only the plain ones the UI makes will do.
fn check_id(id: &str) -> Result<(), String> {
    let plain = !id.is_empty() && id.len() < 60 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if plain { Ok(()) } else { Err("影片編號不正確".into()) }
}

/// Size, length and dimensions of a video on this computer.
#[tauri::command]
pub async fn video_info(path: PathBuf) -> Result<VideoInfo, String> {
    tauri::async_runtime::spawn_blocking(move || convert::info(&path))
        .await
        .map_err(|e| e.to_string())?
}

/// Writes a smaller copy whose shorter side is `side` pixels, and says how far it is with
/// `video://progress` events. Call `video_forget` when the copy is no longer needed.
#[tauri::command]
pub async fn video_shrink(app: AppHandle, id: String, path: PathBuf, side: u32, bitrate: u32) -> Result<Shrunk, String> {
    check_id(&id)?;
    let dir = folder(&app)?.join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.state::<Running>().0.lock().unwrap().entry(id.clone()).or_insert(Job::Starting);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Running>();
        let (ui, name) = (app.clone(), id.clone());
        let report = move |percent| {
            let _ = ui.emit("video://progress", Progress { id: &name, percent });
        };
        let result = convert::shrink(&path, &dir, side, bitrate, report, |action| {
            let mut running = state.0.lock().unwrap();
            if matches!(running.get(&id), Some(Job::Cancelled)) {
                return false;
            }
            #[cfg(windows)]
            running.insert(id.clone(), Job::Working(action));
            #[cfg(not(windows))]
            let () = action;
            true
        });
        let cancelled = matches!(state.0.lock().unwrap().remove(&id), Some(Job::Cancelled));
        if cancelled || result.is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        if cancelled { Err(CANCELLED.into()) } else { result }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stops a conversion; `video_shrink` then fails with "cancelled".
#[tauri::command]
pub fn video_cancel(id: String, running: State<'_, Running>) {
    let mut running = running.0.lock().unwrap();
    // One that is not known has just finished: there is nothing to stop.
    let Some(job) = running.get_mut(&id) else { return };
    #[cfg(windows)]
    if let Job::Working(action) = job {
        let _ = action.Cancel();
    }
    *job = Job::Cancelled;
}

/// Deletes the smaller copy.
#[tauri::command]
pub fn video_forget(app: AppHandle, id: String) -> Result<(), String> {
    check_id(&id)?;
    let _ = std::fs::remove_dir_all(folder(&app)?.join(id));
    Ok(())
}

/// Width and height for a shorter side of `side`, in the same shape. H.264 needs even numbers.
fn fit(width: u32, height: u32, side: u32) -> (u32, u32) {
    let short = width.min(height).max(1);
    let scale = (side as f64 / short as f64).min(1.0);
    let even = |n: u32| ((n as f64 * scale / 2.0).round() as u32 * 2).max(2);
    (even(width), even(height))
}

#[cfg(windows)]
mod convert {
    use super::{Path, Shrunk, VideoInfo, fit};
    use windows::Media::MediaProperties::{MediaEncodingProfile, VideoEncodingQuality};
    use windows::Media::Transcoding::{MediaTranscoder, MediaVideoProcessingAlgorithm, TranscodeFailureReason};
    use windows::Storage::FileProperties::{VideoOrientation, VideoProperties};
    use windows::Storage::{CreationCollisionOption, StorageFile, StorageFolder};
    use windows::Foundation::PropertyValue;
    use windows::core::{Error, GUID, HSTRING};
    use windows_future::{AsyncActionProgressHandler, IAsyncActionWithProgress};

    /// The ordinary colours of HD video. Without these the new file says that its colours are
    /// "reserved", which some players refuse or show wrongly.
    const COLOURS: [(GUID, u32); 4] = [
        (GUID::from_u128(0xdbfbe4d7_0740_4ee0_8192_850ab0e21935), 2), // MF_MT_VIDEO_PRIMARIES: BT.709
        (GUID::from_u128(0x5fb0fce9_be5c_4935_a811_ec838f8eed93), 5), // MF_MT_TRANSFER_FUNCTION: BT.709
        (GUID::from_u128(0x3e23d450_2c75_4d25_a00e_b91670d12327), 1), // MF_MT_YUV_MATRIX: BT.709
        (GUID::from_u128(0xc21b8ee5_b956_4071_8daf_325edf5cab11), 2), // MF_MT_VIDEO_NOMINAL_RANGE: 16–235
    ];

    fn said(what: &'static str) -> impl Fn(Error) -> String {
        move |e| format!("{what}（{}）", e.code())
    }

    fn open(path: &Path) -> Result<(StorageFile, VideoProperties), String> {
        // Windows wants the whole path with its own slashes.
        let whole = path.to_string_lossy().replace('/', "\\");
        let read = || {
            let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(whole.as_str()))?.join()?;
            let seen = file.Properties()?.GetVideoPropertiesAsync()?.join()?;
            Ok((file, seen))
        };
        read().map_err(said("無法讀取影片"))
    }

    fn turned(seen: &VideoProperties) -> bool {
        matches!(seen.Orientation(), Ok(VideoOrientation::Rotate90 | VideoOrientation::Rotate270))
    }

    pub fn info(path: &Path) -> Result<VideoInfo, String> {
        let size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
        let (_, seen) = open(path)?;
        let read = || {
            let (w, h) = (seen.Width()?, seen.Height()?);
            let (width, height) = if turned(&seen) { (h, w) } else { (w, h) };
            let duration_ms = (seen.Duration()?.Duration.max(0) / 10_000) as u64;
            Ok(VideoInfo { width, height, duration_ms, size })
        };
        read().map_err(said("無法讀取影片"))
    }

    pub fn shrink(
        path: &Path,
        dir: &Path,
        side: u32,
        bitrate: u32,
        report: impl Fn(f64) + Send + 'static,
        started: impl FnOnce(IAsyncActionWithProgress<f64>) -> bool,
    ) -> Result<Shrunk, String> {
        let (source, seen) = open(path)?;
        let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or("video".into());
        let name = format!("{stem}.mp4");

        let prepare = || {
            let profile = MediaEncodingProfile::CreateMp4(VideoEncodingQuality::HD720p)?;
            let video = profile.Video()?;
            let (width, height) = fit(seen.Width()?, seen.Height()?, side);
            video.SetWidth(width)?;
            video.SetHeight(height)?;
            video.SetBitrate(bitrate)?;
            for (key, value) in COLOURS {
                video.Properties()?.Insert(key, &PropertyValue::CreateUInt32(value)?)?;
            }
            // As many pictures a second as the original, but no more than 30.
            if let Ok(rate) = MediaEncodingProfile::CreateFromFileAsync(&source)
                .and_then(|job| job.join())
                .and_then(|original| original.Video())
                .and_then(|original| original.FrameRate())
            {
                let (n, d) = (rate.Numerator()?, rate.Denominator()?);
                if n > 0 && d > 0 {
                    let fast = n as f64 / d as f64 > 30.5;
                    video.FrameRate()?.SetNumerator(if fast { 30 } else { n })?;
                    video.FrameRate()?.SetDenominator(if fast { 1 } else { d })?;
                }
            }
            let folder = StorageFolder::GetFolderFromPathAsync(&HSTRING::from(dir))?.join()?;
            let target = folder
                .CreateFileAsync(&HSTRING::from(name.as_str()), CreationCollisionOption::ReplaceExisting)?
                .join()?;
            let transcoder = MediaTranscoder::new()?;
            transcoder.SetHardwareAccelerationEnabled(true)?;
            // The default one turns HDR videos, which many phones film, entirely green.
            transcoder.SetVideoProcessingAlgorithm(MediaVideoProcessingAlgorithm::MrfCrf444)?;
            transcoder.PrepareFileTranscodeAsync(&source, &target, &profile)?.join()
        };
        let ready = prepare().map_err(said("無法壓縮這部影片"))?;
        if !ready.CanTranscode().unwrap_or(false) {
            return Err(match ready.FailureReason() {
                Ok(TranscodeFailureReason::CodecNotFound) => {
                    "Windows 缺少這種影片的解碼器（iPhone 的 HEVC 影片要先從 Microsoft Store 安裝「HEVC 視訊延伸模組」）".into()
                }
                _ => "Windows 無法轉換這種影片".into(),
            });
        }
        let work = || {
            let action = ready.TranscodeAsync()?;
            action.SetProgress(&AsyncActionProgressHandler::new(move |_, percent| {
                report(*percent);
                Ok(())
            }))?;
            if !started(action.clone()) {
                action.Cancel()?;
            }
            action.join()
        };
        work().map_err(said("壓縮影片時發生錯誤"))?;
        let path = dir.join(name);
        let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
        if size == 0 {
            return Err("壓縮後的影片是空的".into());
        }
        Ok(Shrunk { path, size })
    }
}

#[cfg(not(windows))]
mod convert {
    use super::{Path, Shrunk, VideoInfo};

    const ONLY_WINDOWS: &str = "這個功能只能在 Windows 上使用";

    pub fn info(_: &Path) -> Result<VideoInfo, String> {
        Err(ONLY_WINDOWS.into())
    }

    pub fn shrink(
        _: &Path,
        _: &Path,
        _: u32,
        _: u32,
        _: impl Fn(f64) + Send + 'static,
        _: impl FnOnce(()) -> bool,
    ) -> Result<Shrunk, String> {
        Err(ONLY_WINDOWS.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_shape_and_never_enlarges() {
        assert_eq!(fit(3840, 2160, 720), (1280, 720));
        assert_eq!(fit(1080, 1920, 720), (720, 1280));
        assert_eq!(fit(640, 360, 720), (640, 360));
        assert_eq!(fit(1919, 1079, 1080), (1920, 1080));
        assert_eq!(fit(2560, 1080, 480), (1138, 480));
    }

    #[test]
    fn ids_cannot_leave_the_folder() {
        assert!(check_id("local-12").is_ok());
        for bad in ["", "..", "a/b", "a\\b", "C:"] {
            assert!(check_id(bad).is_err());
        }
    }

    /// Converts every file in VIDEO_TEST_DIR. Needs Windows' media tools and real videos:
    /// `VIDEO_TEST_DIR=… cargo test --lib video -- --ignored --nocapture`
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn converts_real_videos() {
        let dir = PathBuf::from(std::env::var("VIDEO_TEST_DIR").unwrap());
        let out = dir.join("out");
        std::fs::create_dir_all(&out).unwrap();
        for entry in std::fs::read_dir(&dir).unwrap().flatten().filter(|e| e.path().is_file()) {
            let path = entry.path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            match convert::info(&path) {
                Ok(i) => println!("{name}: {}x{} {} ms {} bytes", i.width, i.height, i.duration_ms, i.size),
                Err(e) => println!("{name}: {e}"),
            }
            let begun = std::time::Instant::now();
            let steps = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
            let seen = steps.clone();
            let count = move |_| {
                seen.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            };
            let result = convert::shrink(&path, &out, 720, 2_500_000, count, |_| true);
            let steps = steps.load(std::sync::atomic::Ordering::Relaxed);
            println!("   -> {:?} in {:?}, {steps} reports", result.map(|s| s.size), begun.elapsed());
            // Stopping at once must end it as an error, not hang.
            let stopped = out.join("stopped");
            std::fs::create_dir_all(&stopped).unwrap();
            assert!(convert::shrink(&path, &stopped, 480, 1_000_000, |_| {}, |_| false).is_err());
        }
    }
}
