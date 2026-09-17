//! Local runtime settings without shell evaluation or process-environment mutation.

use std::{
    collections::BTreeMap,
    env,
    fs::File,
    io::{self, Read},
    path::PathBuf,
    sync::OnceLock,
};

type Values = BTreeMap<String, String>;
static LOCAL: OnceLock<Result<Values, String>> = OnceLock::new();
const MAX_FILE_BYTES: u64 = 64 * 1024;

fn local() -> &'static Result<Values, String> {
    LOCAL.get_or_init(|| {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.env");
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Values::new()),
            Err(_) => return Err("Could not read the project .env file.".to_owned()),
        };
        let mut bytes = Vec::new();
        file.take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read the project .env file.".to_owned())?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err("The project .env file exceeds 64 KiB.".to_owned());
        }
        let text = String::from_utf8(bytes)
            .map_err(|_| "The project .env file must contain UTF-8 text.".to_owned())?;
        parse(&text)
    })
}

/// Checks the local file before starting the server, without logging values.
pub fn validate_local_file() -> io::Result<()> {
    local()
        .as_ref()
        .map(|_| ())
        .map_err(|message| io::Error::new(io::ErrorKind::InvalidData, message.clone()))
}

/// Reads a process variable first, then the project-root `.env` fallback.
/// Local values are loaded once; restart the server after editing the file.
pub fn value(name: &str) -> Option<String> {
    resolve(name, env::var(name).ok(), local().as_ref().ok())
}

fn resolve(name: &str, process: Option<String>, file: Option<&Values>) -> Option<String> {
    process.or_else(|| file.and_then(|values| values.get(name).cloned()))
}

fn parse(text: &str) -> Result<Values, String> {
    let mut values = Values::new();
    for (index, line) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line).trim();
        let invalid = || {
            format!(
                "Invalid .env assignment at line {}. Values were not logged.",
                index + 1
            )
        };
        let (name, value) = line.split_once('=').ok_or_else(invalid)?;
        let name = name.trim();
        if name.is_empty()
            || !name
                .bytes()
                .enumerate()
                .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit()))
        {
            return Err(invalid());
        }
        let value = value.trim();
        let value = if value.starts_with(['\'', '"']) {
            let quote = value.as_bytes()[0];
            if value.len() < 2 || value.as_bytes().last() != Some(&quote) {
                return Err(invalid());
            }
            &value[1..value.len() - 1]
        } else if value.starts_with('#') {
            ""
        } else {
            value
                .split_once(" #")
                .map_or(value, |(value, _)| value)
                .trim_end()
        };
        // Deliberately literal: no variable expansion, escape evaluation or commands.
        values.insert(name.to_owned(), value.to_owned());
    }
    Ok(values)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_local_map_settings_without_executing_values() -> Result<(), String> {
        let values = parse(
            "# setup\nexport DRONE_CESIUM_ION_TOKEN='example.token'\nDRONE_ALLOW_FREE_SPACE=1 # demo\nDRONE_SITE_MODEL=\"/test site/map.json\"\nLITERAL=$(do-not-run)\nHASH='part#value'\n",
        )?;
        assert_eq!(values["DRONE_CESIUM_ION_TOKEN"], "example.token");
        assert_eq!(values["DRONE_ALLOW_FREE_SPACE"], "1");
        assert_eq!(values["DRONE_SITE_MODEL"], "/test site/map.json");
        assert_eq!(values["LITERAL"], "$(do-not-run)");
        assert_eq!(values["HASH"], "part#value");
        assert_eq!(parse("EMPTY= # add later")?["EMPTY"], "");
        Ok(())
    }

    #[test]
    fn process_values_override_file_including_explicit_empty_values() -> Result<(), String> {
        let values = parse("KEY=file\nKEY=last\n")?;
        assert_eq!(resolve("KEY", None, Some(&values)).as_deref(), Some("last"));
        assert_eq!(
            resolve("KEY", Some("process".to_owned()), Some(&values)).as_deref(),
            Some("process")
        );
        assert_eq!(
            resolve("KEY", Some(String::new()), Some(&values)).as_deref(),
            Some("")
        );
        assert_eq!(resolve("ABSENT", None, Some(&values)), None);
        Ok(())
    }

    #[test]
    fn malformed_file_errors_never_echo_contents() {
        for line in [
            "not-an-assignment",
            "1KEY=sensitive-example",
            "KEY='sensitive-example",
            "KEY=\"sensitive-example'",
        ] {
            let error = parse(line).expect_err("must reject malformed assignment");
            assert!(error.contains("line 1"));
            assert!(!error.contains("sensitive-example"));
        }
    }
}
