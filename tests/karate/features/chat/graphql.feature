@ignore
Feature: Helper: one Hasura GraphQL request as a given role and user

  Scenario:
    * url baseUrl
    # Set the headers here: this feature is called from JavaScript, where the
    # global headers function in karate-config cannot resolve its variables.
    * configure headers = { 'Content-Type': 'application/json', 'x-hasura-admin-secret': '#(adminSecret)', 'x-hasura-role': '#(role)', 'x-hasura-user-id': '#(userId)' }
    Given request { query: '#(query)', variables: '#(variables)' }
    When method POST
    Then status 200
