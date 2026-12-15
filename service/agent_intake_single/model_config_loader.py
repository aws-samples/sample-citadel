import logging, os
from model_mapping import resolve_model_id_from_items
from region import StrictLocalityUnavailableError
from model_types import SlotRequirements, Modality
logger = logging.getLogger(__name__)
_INTAKE_REQ = SlotRequirements(requires_tools=True, modality=Modality.TEXT, requires_converse=True)
_EXTRACTION_REQ = SlotRequirements(requires_tools=False, modality=Modality.TEXT, requires_converse=True)

# Hard cap on catalogue scan pages. The catalogue is a few hundred rows, so a real
# table ends far below this; hitting it means the scan is not ending.
_CATALOG_MAX_PAGES = 1000

class _CatalogPageCapExceeded(RuntimeError):
    pass

def _scan_all_items(table, max_pages):
    # One scan page is at most 1 MB, so a single scan() drops later catalogue rows
    # without an error once the table outgrows it (CIT-677). Follow LastEvaluatedKey
    # to the end with identical scan arguments on every page. A failure on any page,
    # or a hit page cap, raises into _load, which returns the fallback: a partial
    # catalogue is never used as if it were complete.
    # This mirrors arbiter/common/dynamo_pagination.paginate_pages, which is not
    # copied into this container image (it builds from this directory only). A key
    # that is not a non-empty dict (for example a truthy test double) ends the scan.
    items, pages, start_key = [], 0, None
    while True:
        response = table.scan(ExclusiveStartKey=start_key) if start_key else table.scan()
        items.extend(response.get('Items', []))
        last_key = response.get('LastEvaluatedKey')
        if not isinstance(last_key, dict) or not last_key:
            return items
        pages += 1
        if pages >= max_pages:
            raise _CatalogPageCapExceeded('model catalog scan hit the %d-page cap' % max_pages)
        start_key = last_key

def _load(slot, requirements, region, fallback_model_id, dynamodb_resource=None):
    try:
        config_table = os.environ.get('MODEL_CONFIG_TABLE'); catalog_table = os.environ.get('MODEL_CATALOG_TABLE')
        if not config_table or not catalog_table:
            return fallback_model_id
        import boto3
        resource = dynamodb_resource or boto3.resource('dynamodb')
        config_item = resource.Table(config_table).get_item(Key={'scope': 'platform'}).get('Item')
        catalog_items = _scan_all_items(resource.Table(catalog_table), _CATALOG_MAX_PAGES)
        return resolve_model_id_from_items(slot=slot, requirements=requirements, config_item=config_item, catalog_items=catalog_items, region=region, fallback_model_id=fallback_model_id)
    except StrictLocalityUnavailableError:
        # Strict data locality in an unlisted region: refuse, never fall back
        # to a global id that could leave the region (CIT-762).
        raise
    except Exception as exc:
        logger.warning('model resolution failed for slot %s; using fallback: %s', slot, exc)
        return fallback_model_id

def load_intake_model_id(*, region, fallback_model_id, dynamodb_resource=None):
    return _load('intake_agent', _INTAKE_REQ, region, fallback_model_id, dynamodb_resource)

def load_extraction_model_id(*, region, fallback_model_id, dynamodb_resource=None):
    return _load('extraction', _EXTRACTION_REQ, region, fallback_model_id, dynamodb_resource)
