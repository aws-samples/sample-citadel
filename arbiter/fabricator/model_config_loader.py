"""Fabricator model-selection I/O layer.

Resolves the fabricator's effective model from the platform configuration and
model catalog DynamoDB tables, delegating all item->dataclass mapping and the
resolution walk to the shared pure kernel
(``common.model_mapping.resolve_model_id_from_items``), with a bulletproof
fallback to the previously-used default supplied by the caller.

Unlike ``common/`` this module is intentionally NOT pure: it reads environment
variables and DynamoDB. It lives under ``fabricator/`` because the read is a
per-unit concern. Every failure mode — a missing env var, a missing config
item, a malformed catalog item, or any other exception — returns the
caller-supplied fallback and logs a warning. It never crashes module import
for those. The one exception is ``StrictLocalityUnavailableError``, which is
re-raised: under strict data locality in a region the prefix table does not
list, the load is refused instead of falling back to a global id.

The read is a cold-start read (one config get + one catalog scan that follows
every page, per Lambda container). TTL caching can be layered on later without
changing the contract.
"""
import logging
import os

from common.dynamo_pagination import paginate_pages
from common.model_mapping import resolve_model_id_from_items
from common.region import StrictLocalityUnavailableError
from common.model_types import Modality, SlotRequirements

logger = logging.getLogger(__name__)

# Hard cap on catalogue scan pages. The catalogue is a few hundred rows, so a
# real table ends far below this; hitting it means the scan is not ending.
_CATALOG_MAX_PAGES = 1000

_SLOT = 'fabricator'
_REQUIREMENTS = SlotRequirements(
    requires_tools=True,
    modality=Modality.TEXT,
    requires_converse=True,
)


def load_model_id(*, region, fallback_model_id, dynamodb_resource=None):
    """Resolve the fabricator model id, falling back on any failure.

    Returns the resolved inference-profile id when the config and catalog
    tables yield a valid model for the fabricator slot; otherwise returns
    ``fallback_model_id``. Any exception is swallowed (logged as a warning) so
    this never raises, except for ``StrictLocalityUnavailableError`` (re-raised).
    """
    try:
        config_table = os.environ.get('MODEL_CONFIG_TABLE')
        catalog_table = os.environ.get('MODEL_CATALOG_TABLE')
        if not config_table or not catalog_table:
            return fallback_model_id
        import boto3
        resource = dynamodb_resource or boto3.resource('dynamodb')
        config_item = resource.Table(config_table).get_item(Key={'scope': 'platform'}).get('Item')
        # Read EVERY page: one scan page (at most 1 MB) drops later catalogue
        # rows without an error once the table outgrows it (CIT-676). A
        # failure on any page, or a hit page cap, raises into the handler
        # below and returns the fallback: a partial catalogue is never used.
        catalog_items = []
        for page in paginate_pages(
            resource.Table(catalog_table).scan,
            max_pages=_CATALOG_MAX_PAGES,
            raise_on_cap=True,
        ):
            catalog_items.extend(page.get('Items', []))
        return resolve_model_id_from_items(
            slot=_SLOT,
            requirements=_REQUIREMENTS,
            config_item=config_item,
            catalog_items=catalog_items,
            region=region,
            fallback_model_id=fallback_model_id,
        )
    except StrictLocalityUnavailableError:
        # Strict data locality in an unlisted region: refuse, never fall back
        # to a global id that could leave the region (CIT-762).
        raise
    except Exception as exc:
        logger.warning('fabricator model resolution failed; using fallback: %s', exc)
        return fallback_model_id
