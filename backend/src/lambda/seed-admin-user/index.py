import json
import os
import boto3
import cfnresponse
from datetime import datetime, timezone

# The organisation the seeded admin belongs to. The attribute below keeps its
# own literal because org-name-canonical-guard.test.ts reads it from the
# source; test_row_org_matches_the_attribute_the_seed_sets keeps the two equal.
ADMIN_ORGANIZATION = 'Default'
ADMIN_ROLE = 'admin'


def _admin_sub(attributes):
    """The Cognito `sub` out of a list of {'Name', 'Value'} attributes."""
    for attribute in attributes or []:
        if attribute.get('Name') == 'sub' and attribute.get('Value'):
            return attribute['Value']
    raise RuntimeError('Cognito returned no sub for the admin user')


def _write_membership_row(sub):
    """Give the admin its UserOrgMembership row (the authoritative user-to-
    organisation link: the pre-token trigger mints the organisation claim from
    it, and listUsers and getUser decide tenancy from it).

    The write fills a gap only: it never replaces a row that exists (an
    operator may have moved the admin), and a row that exists is success.
    The item has the shape assignUserRole writes, without `revokedBefore`
    (a new user has no session to revoke).
    """
    table = os.environ['USER_ORG_MEMBERSHIP_TABLE']
    ddb_client = boto3.client('dynamodb')
    try:
        ddb_client.put_item(
            TableName=table,
            Item={
                'sub': {'S': sub},
                'orgName': {'S': ADMIN_ORGANIZATION},
                'role': {'S': ADMIN_ROLE},
                'updatedAt': {'S': datetime.now(timezone.utc).isoformat()},
                'updatedBy': {'S': 'seed-admin-user'},
            },
            ConditionExpression='attribute_not_exists(#sub)',
            ExpressionAttributeNames={'#sub': 'sub'},
        )
        print('✓ Wrote the admin membership row')
    except Exception as e:
        code = getattr(e, 'response', {}).get('Error', {}).get('Code')
        if code == 'ConditionalCheckFailedException':
            print('Admin membership row already exists, left untouched')
            return
        raise


def handler(event, context):
    print('Event:', json.dumps(event))
    
    if event['RequestType'] == 'Delete':
        cfnresponse.send(event, context, cfnresponse.SUCCESS, {})
        return
    
    try:
        cognito_client = boto3.client('cognito-idp')
        user_pool_id = os.environ['USER_POOL_ID']
        
        # Get admin user details from environment variables
        admin_email = os.environ.get('ADMIN_EMAIL')
        admin_first_name = os.environ.get('ADMIN_FIRST_NAME', 'Admin')
        admin_last_name = os.environ.get('ADMIN_LAST_NAME', 'User')
        
        if not admin_email:
            print('ADMIN_EMAIL not provided, skipping admin user creation')
            cfnresponse.send(event, context, cfnresponse.SUCCESS, {
                'Message': 'Admin user creation skipped - no email provided'
            })
            return
        
        # Read the auto-generated password from Secrets Manager
        secret_arn = os.environ['ADMIN_PASSWORD_SECRET_ARN']
        sm_client = boto3.client('secretsmanager')
        secret_value = sm_client.get_secret_value(SecretId=secret_arn)
        admin_password = json.loads(secret_value['SecretString'])['password']
        
        print(f'Creating admin user: {admin_email}')
        
        # Check if user already exists
        try:
            existing = cognito_client.admin_get_user(
                UserPoolId=user_pool_id,
                Username=admin_email
            )
            print(f'User {admin_email} already exists, skipping creation')
            # A retry after a run that stopped before the row was written
            # fills the gap here.
            _write_membership_row(_admin_sub(existing.get('UserAttributes')))
            cfnresponse.send(event, context, cfnresponse.SUCCESS, {
                'Message': f'Admin user {admin_email} already exists'
            })
            return
        except cognito_client.exceptions.UserNotFoundException:
            # User doesn't exist, proceed with creation
            pass
        
        # Create the admin user with a temporary password.
        # The user will be forced to change it on first login.
        created = cognito_client.admin_create_user(
            UserPoolId=user_pool_id,
            Username=admin_email,
            UserAttributes=[
                {'Name': 'email', 'Value': admin_email},
                {'Name': 'email_verified', 'Value': 'true'},
                {'Name': 'given_name', 'Value': admin_first_name},
                {'Name': 'family_name', 'Value': admin_last_name},
                {'Name': 'custom:organization', 'Value': 'Default'},
            ],
            TemporaryPassword=admin_password,
            MessageAction='SUPPRESS'  # Don't send welcome email
        )
        
        print(f'✓ Created user: {admin_email} (temporary password — must change on first login)')
        
        # Add user to admin group
        cognito_client.admin_add_user_to_group(
            UserPoolId=user_pool_id,
            Username=admin_email,
            GroupName=ADMIN_ROLE
        )
        
        print(f'✓ Added {admin_email} to admin group')

        # The membership row (CIT-857): without it the admin's token carries
        # no organisation claim and, since listUsers and getUser read the row,
        # the admin's own profile shows no organisation.
        _write_membership_row(_admin_sub(created.get('User', {}).get('Attributes')))
        
        cfnresponse.send(event, context, cfnresponse.SUCCESS, {
            'Message': f'Admin user {admin_email} created successfully',
            'Username': admin_email
        })
        
    except Exception as e:
        print(f'Error creating admin user: {str(e)}')
        cfnresponse.send(event, context, cfnresponse.FAILED, {
            'Message': str(e)
        })
