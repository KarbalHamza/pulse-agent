import os
import logging
from datetime import datetime

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from dotenv import load_dotenv

from models import IssuePayload, AnalysisResult, HealthResponse
from analyzer import IssueAnalyzer

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("pulse-ai-engine")

app = FastAPI(
    title="Pulse AI Engine",
    description="Anomaly detection and root cause analysis for Shopify stores",
    version="1.0.0",
    docs_url="/docs",
    redoc_url="/redoc",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Singleton analyzer instance
_analyzer = IssueAnalyzer()

# Track startup time for health check
_started_at = datetime.utcnow().isoformat()


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    logger.error(f"Unhandled exception on {request.url}: {exc}", exc_info=True)
    return JSONResponse(
        status_code=500,
        content={"detail": "Internal server error", "error": str(exc)},
    )


@app.get("/health", response_model=HealthResponse, summary="Health check")
async def health_check():
    """
    Returns the service health status, version, and model info.
    Used by docker-compose health checks and load balancers.
    """
    return HealthResponse(
        status="ok",
        version="1.0.0",
        model="rule-based + statistical (AnomalyDetector + IssueAnalyzer)",
    )


@app.get("/", summary="Root")
async def root():
    return {
        "service": "Pulse AI Engine",
        "version": "1.0.0",
        "started_at": _started_at,
        "endpoints": ["/analyze", "/health", "/docs"],
    }


@app.post(
    "/analyze",
    response_model=AnalysisResult,
    summary="Analyze a monitoring issue",
    description=(
        "Accepts a structured issue payload from the Node.js workers and returns "
        "a root cause analysis with fix suggestions, severity adjustment, and confidence score."
    ),
)
async def analyze_issue(payload: IssuePayload):
    """
    Analyze a Shopify monitoring issue and return structured root cause + remediation.

    - **issue_type**: Type of issue (e.g., 'zero_price', 'add_to_cart_disabled')
    - **severity**: Reported severity from the scanner
    - **store_domain**: Shopify store domain
    - **details**: Issue-specific data
    - **metrics_history**: Historical metrics for trend analysis
    - **error_logs**: Console or server error logs
    - **check_result**: Full synthetic test result
    """
    logger.info(
        f"Analyzing issue: type={payload.issue_type}, severity={payload.severity}, store={payload.store_domain}"
    )

    try:
        result = _analyzer.analyze(payload)
    except Exception as exc:
        logger.error(f"Analysis failed for {payload.issue_type}: {exc}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Analysis error: {str(exc)}")

    logger.info(
        f"Analysis complete: type={payload.issue_type}, "
        f"severity={result.severity}, confidence={result.confidence:.2f}"
    )

    return result


@app.post(
    "/batch-analyze",
    response_model=list[AnalysisResult],
    summary="Analyze multiple issues at once",
)
async def batch_analyze(payloads: list[IssuePayload]):
    """
    Batch endpoint to analyze multiple issues in a single request.
    Returns a list of AnalysisResult in the same order as the input.
    """
    if len(payloads) > 50:
        raise HTTPException(status_code=400, detail="Maximum 50 issues per batch request")

    results = []
    for payload in payloads:
        try:
            result = _analyzer.analyze(payload)
            results.append(result)
        except Exception as exc:
            logger.error(f"Batch analysis failed for {payload.issue_type}: {exc}")
            # Return a fallback result rather than failing the whole batch
            results.append(
                AnalysisResult(
                    root_cause=f"Analysis failed: {str(exc)}",
                    severity=payload.severity,
                    fix_suggestion="Investigate manually.",
                    impact="Unknown",
                    confidence=0.0,
                    tags=["analysis_error"],
                )
            )

    return results


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "main:app",
        host=os.getenv("HOST", "0.0.0.0"),
        port=int(os.getenv("PORT", "8000")),
        reload=os.getenv("RELOAD", "false").lower() == "true",
        workers=int(os.getenv("WORKERS", "1")),
        log_level=os.getenv("LOG_LEVEL", "info"),
    )
