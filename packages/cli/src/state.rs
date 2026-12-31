use crate::wire::Blob;
use fs2::FileExt;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub fleet_id: String,
    pub installation_id: String,
    pub window_id: String,
    pub window_generation: u64,
    pub pane_id: String,
    pub pane_generation: u64,
}

#[derive(Deserialize, Serialize)]
pub struct Request {
    pub target: Target,
    pub controller_id: String,
    pub id: Uuid,
    pub service_url: String,
    pub action: String,
    pub args: Value,
    pub capture_path: Option<PathBuf>,
}

impl Request {
    pub fn summary(&self) -> Value {
        let mut summary = json!({
            "requestId":self.id,"target":self.target,"action":self.action,"out":self.capture_path,
        });
        if self.action == "show" {
            let kind = self.args["kind"].clone();
            if let Some(url) = self.args["url"].as_str() {
                summary["input"] = json!({
                    "kind":kind,"origin":url_origin(url),
                    "urlSha256":format!("{:x}", Sha256::digest(url.as_bytes())),
                });
            } else if let Some(file) = self.args.get("file") {
                summary["input"] = json!({
                    "kind":kind,"sha256":file["sha256"],"byteLength":file["byteLength"],
                    "mediaType":file["mediaType"],
                });
            }
        } else if self.action == "close" {
            summary["input"] = json!({
                "scope":self.args["scope"],
                "affected":self.args["affected"],
                "expectedInventoryRevision":self.args["expectedInventoryRevision"],
                "expectedTopologyRevision":self.args["expectedTopologyRevision"],
            });
        } else if self.action.starts_with("browser.") {
            summary["input"] = self.args.clone();
        }
        summary
    }
}

fn url_origin(url: &str) -> Option<String> {
    let (scheme, location) = url.split_once("://")?;
    if !matches!(scheme, "http" | "https" | "ws" | "wss") {
        return None;
    }
    let authority = location
        .split(['/', '?', '#'])
        .next()?
        .rsplit('@')
        .next()?
        .parse::<tungstenite::http::uri::Authority>()
        .ok()?;
    Some(format!("{scheme}://{authority}"))
}

#[derive(Deserialize, Serialize)]
pub struct Fleet {
    pub id: String,
    pub url: String,
}

/// The state directory, and whether `--state-root` selected it.
#[derive(Clone)]
pub struct State(PathBuf, bool);

impl State {
    pub fn open(root: Option<PathBuf>) -> io::Result<Self> {
        let selected = root.is_some();
        let root = root
            .or_else(|| dirs::data_local_dir().map(|root| root.join("surf-ace")))
            .ok_or_else(|| {
                io::Error::other("Use --state-root to select a local state directory")
            })?;
        let root = std::path::absolute(root)?;
        for name in ["requests", "consumers", "annotation-images", "notes"] {
            fs::create_dir_all(root.join(name))?;
        }
        Ok(Self(root, selected))
    }

    /// The `--state-root` words, quoted for a shell, that select this directory
    /// in another command. Empty for the default directory.
    pub fn option(&self) -> String {
        if !self.1 {
            return String::new();
        }
        let path = self.0.to_string_lossy();
        let plain = |c: char| c.is_ascii_alphanumeric() || "/._-".contains(c);
        if path.chars().all(plain) {
            format!("--state-root {path} ")
        } else {
            format!("--state-root '{}' ", path.replace('\'', r"'\''"))
        }
    }

    // Changes to the selected fleet and initial controller identity are
    // serialized across independent CLI invocations using the same directory.
    fn binding_lock(&self) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.0.join("binding.lock"))?;
        FileExt::lock_exclusive(&file)?;
        Ok(file)
    }

    pub fn controller(&self) -> io::Result<String> {
        let _lock = self.binding_lock()?;
        let path = self.0.join("controller.json");
        if let Some(controller) = read_optional(&path)? {
            return Ok(controller);
        }
        let controller = Uuid::new_v4().to_string();
        save_json(&path, &controller)?;
        Ok(controller)
    }

    pub fn fleet(&self) -> io::Result<Option<Fleet>> {
        read_optional(&self.0.join("fleet.json"))
    }

    pub fn remember_fleet(&self, fleet: &Fleet) -> io::Result<bool> {
        let _lock = self.binding_lock()?;
        if self.fleet()?.is_some_and(|saved| saved.id != fleet.id) {
            return Ok(false);
        }
        save_json(&self.0.join("fleet.json"), fleet)?;
        Ok(true)
    }

    pub fn switch_fleet(&self, fleet: &Fleet) -> io::Result<()> {
        let _lock = self.binding_lock()?;
        save_json(&self.0.join("fleet.json"), fleet)
    }

    pub fn request(&self, id: Uuid) -> io::Result<Option<Request>> {
        read_optional(&self.0.join("requests").join(format!("{id}.json")))
    }

    pub fn save_request(&self, request: &Request) -> io::Result<()> {
        save_json(
            &self.0.join("requests").join(format!("{}.json", request.id)),
            request,
        )
    }

    pub fn request_ids(&self) -> io::Result<Vec<String>> {
        let mut ids = Vec::new();
        for entry in fs::read_dir(self.0.join("requests"))? {
            let path = entry?.path();
            if path.extension().is_some_and(|ext| ext == "json") {
                if let Some(id) = path.file_stem().and_then(|name| name.to_str()) {
                    ids.push(id.to_owned());
                }
            }
        }
        ids.sort_unstable();
        Ok(ids)
    }

    pub fn spool_path(&self, request: Uuid) -> PathBuf {
        self.0.join("requests").join(format!("{request}.blob"))
    }

    pub fn spool(&self, id: Uuid, path: &Path, media_type: &str) -> io::Result<Blob> {
        let destination = self.spool_path(id);
        let mut to = temporary(&destination)?;
        let mut from = File::open(path)?;
        let mut digest = Sha256::new();
        let mut size = 0u64;
        let mut buffer = [0; crate::wire::PART_SIZE];
        loop {
            let count = from.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            to.write_all(&buffer[..count])?;
            digest.update(&buffer[..count]);
            size += count as u64;
        }
        finish_file(to, &destination)?;
        Ok(Blob {
            transfer_id: Uuid::new_v4(),
            byte_length: size.to_string(),
            media_type: media_type.to_owned(),
            sha256: format!("{:x}", digest.finalize()),
            name: path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned()),
        })
    }

    pub fn consumer_path(&self, fleet: &str, consumer: &str) -> PathBuf {
        let key = serde_json::to_vec(&(fleet, consumer)).expect("strings serialize");
        self.0
            .join("consumers")
            .join(format!("{:x}.json", Sha256::digest(key)))
    }

    pub fn notes_path(&self, key: &str) -> PathBuf {
        self.0
            .join("notes")
            .join(format!("{:x}.json", Sha256::digest(key.as_bytes())))
    }

    pub fn annotation_image(&self, digest: &str) -> PathBuf {
        self.0
            .join("annotation-images")
            .join(format!("{digest}.png"))
    }

    fn view_path(&self, target: &Target) -> PathBuf {
        let key = serde_json::to_vec(&(
            &target.fleet_id,
            &target.installation_id,
            &target.window_id,
            target.window_generation,
            &target.pane_id,
            target.pane_generation,
        ))
        .expect("target fields serialize");
        self.0
            .join("views")
            .join(format!("{:x}.json", Sha256::digest(key)))
    }

    pub fn browser_view(&self, target: &Target) -> io::Result<Option<Value>> {
        read_optional(&self.view_path(target))
    }

    pub fn save_browser_view(&self, target: &Target, view: &Value) -> io::Result<()> {
        let _lock = self.binding_lock()?;
        fs::create_dir_all(self.0.join("views"))?;
        save_json(&self.view_path(target), view)
    }
}

pub fn read_optional<T: DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn temporary(path: &Path) -> io::Result<NamedTempFile> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing output directory"))?;
    NamedTempFile::new_in(parent)
}

pub fn save_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let mut file = temporary(path)?;
    serde_json::to_writer(&mut file, value)?;
    finish_file(file, path)
}

pub fn finish_file(file: NamedTempFile, path: &Path) -> io::Result<()> {
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    File::open(path.parent().expect("output path has a parent"))?.sync_all()?;
    Ok(())
}
