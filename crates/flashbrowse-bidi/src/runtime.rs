//! Runtime helper for `flashbrowse-bidi` asynchronous operations.

use std::future::{poll_fn, Future};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Mutex, OnceLock};
use std::task::Poll;

use crate::BidiError;

static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
static INITIALIZING: Mutex<()> = Mutex::new(());

fn runtime() -> Result<&'static tokio::runtime::Runtime, BidiError> {
    if let Some(runtime) = RUNTIME.get() {
        return Ok(runtime);
    }
    let _guard = INITIALIZING
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(runtime) = RUNTIME.get() {
        return Ok(runtime);
    }
    let built = catch_unwind(AssertUnwindSafe(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
    }));
    let runtime = match built {
        Ok(Ok(runtime)) => runtime,
        Ok(Err(error)) => {
            return Err(BidiError::Io(std::io::Error::other(format!(
                "cannot start flashbrowse bidi runtime: {error}"
            ))));
        }
        Err(payload) => {
            discard_panic_payload(payload);
            return Err(internal_panic_error());
        }
    };
    if let Err(runtime) = RUNTIME.set(runtime) {
        runtime.shutdown_background();
    }
    RUNTIME.get().ok_or_else(|| {
        BidiError::Io(std::io::Error::other(
            "cannot retain flashbrowse bidi runtime",
        ))
    })
}

/// Start a task on the `flashbrowse-bidi` runtime.
pub fn spawn<F>(future: F) -> Result<tokio::task::JoinHandle<F::Output>, BidiError>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    Ok(runtime()?.spawn(future))
}

/// Poll a future with a runtime that has I/O and timers enabled.
pub async fn run<F: Future>(future: F) -> Result<F::Output, BidiError> {
    let mut future = GuardedFuture {
        future: Some(Box::pin(future)),
    };
    let runtime = runtime()?;
    poll_fn(|context| {
        let Some(active) = future.future.as_mut() else {
            return Poll::Ready(Err(internal_panic_error()));
        };
        let result = catch_unwind(AssertUnwindSafe(|| {
            let _guard = runtime.enter();
            active.as_mut().poll(context)
        }));
        match result {
            Ok(Poll::Pending) => Poll::Pending,
            Ok(Poll::Ready(output)) => {
                let completed = future.future.take();
                if let Err(payload) = catch_unwind(AssertUnwindSafe(|| drop(completed))) {
                    discard_panic_payload(payload);
                    discard_without_unwinding(output);
                    Poll::Ready(Err(internal_panic_error()))
                } else {
                    Poll::Ready(Ok(output))
                }
            }
            Err(payload) => {
                if let Some(active) = future.future.take() {
                    discard_without_unwinding(active);
                }
                discard_panic_payload(payload);
                Poll::Ready(Err(internal_panic_error()))
            }
        }
    })
    .await
}

struct GuardedFuture<F: Future> {
    future: Option<std::pin::Pin<Box<F>>>,
}

impl<F: Future> Drop for GuardedFuture<F> {
    fn drop(&mut self) {
        if let Some(future) = self.future.take() {
            discard_without_unwinding(future);
        }
    }
}

fn internal_panic_error() -> BidiError {
    BidiError::Io(std::io::Error::other(
        "flashbrowse bidi asynchronous operation failed unexpectedly",
    ))
}

fn discard_without_unwinding<T>(value: T) {
    if std::thread::panicking() {
        std::mem::forget(value);
        return;
    }
    if let Err(payload) = catch_unwind(AssertUnwindSafe(|| drop(value))) {
        discard_panic_payload(payload);
    }
}

#[doc(hidden)]
pub fn discard_panic_payload(payload: Box<dyn std::any::Any + Send>) {
    if std::thread::panicking() {
        std::mem::forget(payload);
        return;
    }
    if let Err(secondary_payload) = catch_unwind(AssertUnwindSafe(|| drop(payload))) {
        std::mem::forget(secondary_payload);
    }
}
