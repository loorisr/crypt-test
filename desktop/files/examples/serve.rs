//! Gives the tests in test/ access to this library, through the standard input and output.
//! Every message is a JSON text, then raw bytes, each preceded by its length on 4 bytes.

use std::collections::HashMap;
use std::io::{Read, Write, stdin, stdout};
use std::path::Path;

use coffre_files::{Chosen, Container, Export, Result, list, safe_name};
use serde_json::{Value, json};

#[derive(Default)]
struct Files {
    next: u64,
    containers: HashMap<u64, Container>,
    exports: HashMap<u64, Export>,
    chosen: HashMap<u64, Chosen>,
}

impl Files {
    fn answer(&mut self, ask: &Value, bytes: &[u8]) -> Result<(Value, Vec<u8>)> {
        let number = |key: &str| ask[key].as_u64().unwrap_or_default();
        let text = |key: &str| ask[key].as_str().unwrap_or_default();
        let id = number("id");
        self.next += 1;
        let new = self.next;
        let done = Ok((Value::Null, vec![]));
        match text("do") {
            "open" => {
                let container = Container::open(text("path"))?;
                let size = container.size();
                self.containers.insert(new, container);
                return Ok((json!({ "id": new, "size": size }), vec![]));
            }
            "create" => {
                self.containers.insert(new, Container::create(text("path")));
                return Ok((json!({ "id": new }), vec![]));
            }
            "exportCreate" => {
                self.exports.insert(new, Export::create(text("path"))?);
                return Ok((json!({ "id": new }), vec![]));
            }
            "exportCreateIn" => {
                self.exports.insert(new, Export::create_in(Path::new(text("path")), text("relative"))?);
                return Ok((json!({ "id": new }), vec![]));
            }
            "exportWrite" => self.exports.get_mut(&id).ok_or("?")?.write(bytes)?,
            "exportEnd" => {
                let export = self.exports.remove(&id).ok_or("?")?;
                if ask["complete"] == true {
                    export.finish();
                }
            }
            "safeName" => return Ok((json!(safe_name(text("name"))), vec![])),
            "list" => {
                let (files, skipped) = list(&[text("path").into()])?;
                let mut out = vec![];
                for file in files {
                    self.next += 1;
                    out.push(json!({ "id": self.next, "name": file.name, "size": file.size, "modified": file.modified }));
                    self.chosen.insert(self.next, file);
                }
                return Ok((json!({ "files": out, "skipped": skipped }), vec![]));
            }
            "chosenRead" => return Ok((Value::Null, self.chosen[&id].read(number("start"), number("end"))?)),
            other => {
                let container = self.containers.get_mut(&id).ok_or("?")?;
                match other {
                    "read" => return Ok((Value::Null, container.read(number("start"), number("end"))?)),
                    "write" => container.write(number("position"), bytes)?,
                    "truncate" => container.truncate(number("size"))?,
                    "sync" => container.sync()?,
                    "replaceBegin" => container.replace_begin()?,
                    "replaceAppend" => container.replace_append(bytes)?,
                    "replaceCopy" => container.replace_copy(number("start"), number("end"))?,
                    "replaceCommit" => container.replace_commit()?,
                    "replaceAbort" => container.replace_abort(),
                    "close" => container.close(),
                    _ => return Err(format!("unknown: {other}")),
                }
            }
        }
        done
    }
}

fn receive() -> Option<Vec<u8>> {
    let mut length = [0; 4];
    stdin().read_exact(&mut length).ok()?;
    let mut bytes = vec![0; u32::from_le_bytes(length) as usize];
    stdin().read_exact(&mut bytes).ok()?;
    Some(bytes)
}

fn send(bytes: &[u8]) {
    let mut out = stdout().lock();
    out.write_all(&(bytes.len() as u32).to_le_bytes()).unwrap();
    out.write_all(bytes).unwrap();
}

fn main() {
    let mut files = Files::default();
    while let (Some(ask), Some(bytes)) = (receive(), receive()) {
        let ask: Value = serde_json::from_slice(&ask).unwrap();
        let (json, bytes) = match files.answer(&ask, &bytes) {
            Ok((value, bytes)) => (json!({ "ok": value }), bytes),
            Err(message) => (json!({ "error": message }), vec![]),
        };
        send(json.to_string().as_bytes());
        send(&bytes);
        stdout().flush().unwrap();
    }
}
