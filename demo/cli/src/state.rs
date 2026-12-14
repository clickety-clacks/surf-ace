use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    env, fs,
    io::{self, Write},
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
    pub request_id: String,
    pub service_url: String,
    pub capture_path: Option<PathBuf>,
}

#[derive(Deserialize, Serialize)]
pub struct Fleet {
    pub id: String,
    pub url: String,
}

pub struct State(PathBuf);

impl State {
    pub fn open() -> io::Result<Self> {
        let root = env::var_os("SURF_ACE_DEMO_STATE")
            .map(PathBuf::from)
            .or_else(|| dirs::data_local_dir().map(|root| root.join("surf-ace-demo")))
            .ok_or_else(|| {
                io::Error::other("Set SURF_ACE_DEMO_STATE to a local state directory")
            })?;
        fs::create_dir_all(root.join("requests"))?;
        Ok(Self(root))
    }

    pub fn controller(&self) -> io::Result<String> {
        let path = self.0.join("controller.json");
        if let Some(controller) = read_optional(&path)? {
            return Ok(controller);
        }
        let controller = Uuid::new_v4().to_string();
        let file = json_file(&path, &controller)?;
        match file.persist_noclobber(&path) {
            Ok(_) => {
                sync_parent(&path)?;
                Ok(controller)
            }
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                sync_parent(&path)?;
                read_json(&path)
            }
            Err(error) => Err(error.error),
        }
    }

    pub fn fleet(&self) -> io::Result<Option<Fleet>> {
        read_optional(&self.0.join("fleet.json"))
    }

    pub fn remember_fleet(&self, fleet: &Fleet) -> io::Result<bool> {
        let path = self.0.join("fleet.json");
        let bound = match self.fleet()? {
            Some(bound) => bound,
            None => match json_file(&path, fleet)?.persist_noclobber(&path) {
                Ok(_) => {
                    sync_parent(&path)?;
                    return Ok(true);
                }
                Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                    read_json(&path)?
                }
                Err(error) => return Err(error.error),
            },
        };
        if bound.id != fleet.id {
            return Ok(false);
        }
        save_json(&path, fleet)?;
        Ok(true)
    }

    pub fn request(&self, id: Uuid) -> io::Result<Option<Request>> {
        read_optional(&self.request_path(&id.to_string()))
    }

    pub fn save_request(&self, request: &Request) -> io::Result<()> {
        save_json(&self.request_path(&request.request_id), request)
    }

    fn request_path(&self, id: &str) -> PathBuf {
        self.0.join("requests").join(format!("{id}.json"))
    }
}

fn read_json<T: DeserializeOwned>(path: &Path) -> io::Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

fn read_optional<T: DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    match read_json(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn json_file(path: &Path, value: &impl Serialize) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(path.parent().expect("state path has a parent"))?;
    serde_json::to_writer(&mut file, value)?;
    file.as_file().sync_all()?;
    Ok(file)
}

fn save_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    json_file(path, value)?
        .persist(path)
        .map_err(|error| error.error)?;
    sync_parent(path)
}

pub fn save_capture(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = NamedTempFile::new_in(path.parent().expect("absolute path has a parent"))?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    sync_parent(path)
}

#[cfg(unix)]
fn sync_parent(path: &Path) -> io::Result<()> {
    fs::File::open(path.parent().expect("state path has a parent"))?.sync_all()
}

#[cfg(not(unix))]
fn sync_parent(_path: &Path) -> io::Result<()> {
    Ok(())
}
