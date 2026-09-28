//! Python bindings for the Rust planning core, built with PyO3 and maturin into
//! the `drone_traj_core` extension module of the `drone-traj-core` package.
//!
//! Requests and responses cross the boundary as UTF-8 JSON bytes. The HTTP
//! services forward request bodies unchanged and return the serialized output
//! directly, so no intermediate Python objects are built for the large
//! reference arrays. The GIL is released while Rust parses, plans and
//! serializes, so concurrent requests run on separate threads in parallel.

use std::path::PathBuf;

use drone_app::{
    SCHEMA_VERSION, ScenarioRequest,
    inspection::InspectionRequest,
    mission::{MissionError, MissionPlanRequest, MissionService},
    presets, run_scenario,
};
use pyo3::{create_exception, exceptions::PyValueError, prelude::*, types::PyBytes};
use serde::Serialize;

create_exception!(
    drone_traj_core,
    PlanningError,
    PyValueError,
    "Base class for every planning failure raised by the Rust core."
);
create_exception!(
    drone_traj_core,
    MalformedRequest,
    PlanningError,
    "The request body is not valid JSON for the expected fields."
);
create_exception!(
    drone_traj_core,
    InvalidRequest,
    PlanningError,
    "The request is well formed but outside the supported planning domain."
);
create_exception!(
    drone_traj_core,
    PlanningUnavailable,
    PlanningError,
    "Mission planning is not configured for this service."
);
create_exception!(
    drone_traj_core,
    PlanningFailed,
    PlanningError,
    "Planning or sampling failed unexpectedly."
);

enum Failure {
    Malformed(String),
    Invalid(String),
    Unavailable(String),
    Failed(String),
}

impl From<Failure> for PyErr {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Malformed(message) => MalformedRequest::new_err(message),
            Failure::Invalid(message) => InvalidRequest::new_err(message),
            Failure::Unavailable(message) => PlanningUnavailable::new_err(message),
            Failure::Failed(message) => PlanningFailed::new_err(message),
        }
    }
}

impl From<MissionError> for Failure {
    fn from(error: MissionError) -> Self {
        let message = error.to_string();
        match error {
            MissionError::Invalid(_) => Self::Invalid(message),
            MissionError::Unavailable(_) => Self::Unavailable(message),
            MissionError::Failed(_) => Self::Failed(message),
        }
    }
}

fn encode(value: &impl Serialize) -> Result<Vec<u8>, Failure> {
    serde_json::to_vec(value).map_err(|_| Failure::Failed("Could not serialize response.".into()))
}

fn bytes<'py>(py: Python<'py>, result: Result<Vec<u8>, Failure>) -> PyResult<Bound<'py, PyBytes>> {
    Ok(PyBytes::new(py, &result?))
}

/// Returns the scenario presets as JSON bytes.
#[pyfunction]
fn presets_json(py: Python<'_>) -> PyResult<Bound<'_, PyBytes>> {
    bytes(py, encode(&presets()))
}

/// Plans one research scenario from JSON request bytes and returns JSON output bytes.
///
/// Omitted fields take the urban preset. Raises `MalformedRequest` for bad JSON
/// or unknown fields and `InvalidRequest` when validation or planning rejects it.
#[pyfunction]
fn run_scenario_json<'py>(py: Python<'py>, request: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
    let result = py.detach(|| {
        let scenario: ScenarioRequest = serde_json::from_slice(request)
            .map_err(|error| Failure::Malformed(format!("Invalid scenario JSON: {error}")))?;
        let output = run_scenario(scenario).map_err(|error| Failure::Invalid(error.to_string()))?;
        encode(&output)
    });
    bytes(py, result)
}

/// Mission planning geometry: an independent site model, an explicit
/// free-space demonstration, or a disabled planner with an operator message.
#[pyclass(frozen, module = "drone_traj_core")]
struct MissionPlanner {
    service: MissionService,
}

#[pymethods]
impl MissionPlanner {
    /// Creates a planner for the labeled free-space demonstration.
    #[staticmethod]
    fn free_space() -> Self {
        Self {
            service: MissionService::free_space(),
        }
    }

    /// Loads and validates a bounded JSON site model file.
    #[staticmethod]
    fn from_site_model(py: Python<'_>, path: PathBuf) -> PyResult<Self> {
        let service = py
            .detach(|| MissionService::load_site_model(&path))
            .map_err(Failure::from)?;
        Ok(Self { service })
    }

    /// Plans a mission from JSON request bytes and returns JSON output bytes.
    fn plan_json<'py>(&self, py: Python<'py>, request: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        let result = py.detach(|| {
            let input: MissionPlanRequest = serde_json::from_slice(request).map_err(|_| {
                Failure::Malformed("Send valid takeoff and landing coordinates.".into())
            })?;
            encode(&self.service.plan(input)?)
        });
        bytes(py, result)
    }

    /// Plans an inspection of a marked structure from JSON request bytes and
    /// returns JSON output bytes.
    fn inspect_json<'py>(&self, py: Python<'py>, request: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        let result = py.detach(|| {
            let input: InspectionRequest = serde_json::from_slice(request).map_err(|error| {
                Failure::Malformed(format!("Invalid inspection request: {error}"))
            })?;
            encode(&self.service.inspect(input)?)
        });
        bytes(py, result)
    }
}

/// The compiled extension module `drone_traj_core`.
#[pymodule]
fn drone_traj_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
    let py = module.py();
    module.add("SCHEMA_VERSION", SCHEMA_VERSION)?;
    module.add_function(wrap_pyfunction!(presets_json, module)?)?;
    module.add_function(wrap_pyfunction!(run_scenario_json, module)?)?;
    module.add_class::<MissionPlanner>()?;
    for (name, error) in [
        ("PlanningError", py.get_type::<PlanningError>()),
        ("MalformedRequest", py.get_type::<MalformedRequest>()),
        ("InvalidRequest", py.get_type::<InvalidRequest>()),
        ("PlanningUnavailable", py.get_type::<PlanningUnavailable>()),
        ("PlanningFailed", py.get_type::<PlanningFailed>()),
    ] {
        module.add(name, error)?;
    }
    Ok(())
}
