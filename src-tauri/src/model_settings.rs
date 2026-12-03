use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{env, fs, path::PathBuf, process::Command};

#[derive(Default, Deserialize)]
pub(crate) struct ModelSettings {
    pub model: Option<String>,
    pub effort: Option<String>,
    #[serde(default)]
    pub fast: bool,
}

#[derive(Serialize)]
pub(crate) struct ModelChoice {
    pub value: String,
    pub label: String,
}

#[derive(Serialize)]
pub(crate) struct ModelCatalog {
    pub models: Vec<ModelChoice>,
    pub fast_available: bool,
}

impl ModelChoice {
    pub fn new(value: &str, label: &str) -> Self {
        Self {
            value: value.into(),
            label: label.into(),
        }
    }
}

const EFFORTS: [&str; 6] = ["minimal", "low", "medium", "high", "xhigh", "max"];

fn effort_rank(value: &str) -> Option<usize> {
    let value = if value.eq_ignore_ascii_case("extra") {
        "xhigh"
    } else {
        value
    };
    EFFORTS
        .iter()
        .position(|effort| effort.eq_ignore_ascii_case(value))
}

pub(crate) fn supported_effort<'a>(
    requested: &str,
    choices: impl IntoIterator<Item = &'a str>,
) -> Option<&'a str> {
    let requested = effort_rank(requested)?;
    choices
        .into_iter()
        .filter_map(|choice| effort_rank(choice).map(|rank| (choice, rank)))
        .min_by_key(|&(_, rank)| (rank > requested, rank.abs_diff(requested)))
        .map(|(choice, _)| choice)
}

fn codex_catalog() -> Option<Value> {
    let home = env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join(".codex")))
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))?;
    serde_json::from_slice(&fs::read(home.join("models_cache.json")).ok()?).ok()
}

fn cli_models(agent: &str) -> Vec<ModelChoice> {
    if agent == "claude" {
        return [("haiku", "Haiku"), ("sonnet", "Sonnet"), ("opus", "Opus")]
            .into_iter()
            .map(|(id, name)| ModelChoice::new(id, name))
            .collect();
    }
    let cached = codex_catalog().and_then(|catalog| {
        Some(
            catalog["models"]
                .as_array()?
                .iter()
                .filter(|model| model["visibility"] == "list")
                .filter_map(|model| {
                    let id = model["slug"].as_str()?;
                    Some(ModelChoice::new(
                        id,
                        model["display_name"].as_str().unwrap_or(id),
                    ))
                })
                .collect::<Vec<_>>(),
        )
    });
    cached
        .filter(|models| !models.is_empty())
        .unwrap_or_else(|| {
            [
                ("gpt-6.2-sol", "GPT-6.2 Sol"),
                ("gpt-6.2-astra", "GPT-6.2 Astra"),
                ("gpt-6.1-terra", "GPT-6.1 Terra"),
                ("gpt-6-luna", "GPT-6 Luna"),
            ]
            .into_iter()
            .map(|(id, name)| ModelChoice::new(id, name))
            .collect()
        })
}

fn cli_fast_available(agent: &str, model: Option<&str>) -> bool {
    match agent {
        "chatgpt" => model.is_none_or(|model| {
            matches!(
                model,
                "gpt-6.2-sol"
                    | "gpt-6.2-astra"
                    | "gpt-6.1-sol"
                    | "gpt-6.1-terra"
                    | "gpt-6-astra"
                    | "gpt-6-sol"
                    | "gpt-6-luna"
                    | "gpt-5.6-sol"
            )
        }),
        "claude" => matches!(model, Some("opus")),
        _ => false,
    }
}

pub(crate) fn cli_model_catalog(agent: &str, model: Option<&str>) -> ModelCatalog {
    ModelCatalog {
        models: cli_models(agent),
        fast_available: cli_fast_available(agent, model),
    }
}

pub(crate) fn apply_cli_settings(
    cmd: &mut Command,
    agent: &str,
    settings: &ModelSettings,
) -> Result<(), String> {
    if let Some(model) = settings.model.as_deref() {
        if !model
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            || !model
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        {
            return Err("Invalid CLI model ID.".into());
        }
        cmd.args(["--model", model]);
    }
    if settings.fast {
        if !cli_fast_available(agent, settings.model.as_deref()) {
            return Err("Fast is unavailable for the selected model. Choose a supported model or turn Fast off.".into());
        }
        if agent == "chatgpt" {
            cmd.args([
                "--config",
                "features.fast_mode=true",
                "--config",
                "service_tier=\"fast\"",
            ]);
        } else {
            cmd.args(["--settings", r#"{"fastMode":true}"#]);
        }
    }
    let Some(requested) = settings.effort.as_deref() else {
        return Ok(());
    };
    if agent == "chatgpt" {
        let catalog = codex_catalog();
        let levels = catalog.as_ref().and_then(|catalog| {
            let model = settings.model.as_deref()?;
            catalog["models"]
                .as_array()?
                .iter()
                .find(|entry| entry["slug"] == model)?["supported_reasoning_levels"]
                .as_array()
        });
        let effort = match levels {
            Some(levels) => supported_effort(
                requested,
                levels.iter().filter_map(|level| level["effort"].as_str()),
            ),
            None => supported_effort(requested, ["low", "medium", "high", "xhigh"]),
        };
        if let Some(effort) = effort {
            cmd.args(["--config", &format!("model_reasoning_effort=\"{effort}\"")]);
        }
    } else if let Some(effort) = supported_effort(requested, ["low", "medium", "high", "xhigh"]) {
        cmd.args(["--effort", effort]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_supported_effort_without_increasing_it_unnecessarily() {
        assert_eq!(supported_effort("xhigh", ["low", "high"]), Some("high"));
        assert_eq!(supported_effort("xhigh", ["low", "extra"]), Some("extra"));
        assert_eq!(supported_effort("low", ["medium", "high"]), Some("medium"));
        assert_eq!(supported_effort("high", ["unknown"]), None);
    }

    #[test]
    fn applies_fast_without_changing_reasoning_and_rejects_unsupported_models() {
        let allowed = ModelSettings {
            model: Some("opus".into()),
            fast: true,
            ..Default::default()
        };
        let mut claude = Command::new("claude");
        apply_cli_settings(&mut claude, "claude", &allowed).unwrap();
        assert_eq!(
            claude.get_args().collect::<Vec<_>>(),
            ["--model", "opus", "--settings", r#"{"fastMode":true}"#]
        );
        let denied = ModelSettings {
            model: Some("sonnet".into()),
            ..allowed
        };
        assert!(apply_cli_settings(&mut claude, "claude", &denied).is_err());
        let mut codex = Command::new("codex");
        let fast = ModelSettings {
            fast: true,
            ..Default::default()
        };
        apply_cli_settings(&mut codex, "chatgpt", &fast).unwrap();
        assert_eq!(
            codex.get_args().collect::<Vec<_>>(),
            [
                "--config",
                "features.fast_mode=true",
                "--config",
                "service_tier=\"fast\""
            ]
        );
    }

    #[test]
    fn passes_cli_model_and_effort_as_separate_arguments() {
        let settings = ModelSettings {
            model: Some("sonnet".into()),
            effort: Some("low".into()),
            ..Default::default()
        };
        let mut claude = Command::new("claude");
        apply_cli_settings(&mut claude, "claude", &settings).unwrap();
        assert_eq!(
            claude.get_args().collect::<Vec<_>>(),
            ["--model", "sonnet", "--effort", "low"]
        );
        let settings = ModelSettings {
            model: None,
            effort: Some("low".into()),
            ..Default::default()
        };
        let mut codex = Command::new("codex");
        apply_cli_settings(&mut codex, "chatgpt", &settings).unwrap();
        assert_eq!(
            codex.get_args().collect::<Vec<_>>(),
            ["--config", "model_reasoning_effort=\"low\""]
        );
    }
}
