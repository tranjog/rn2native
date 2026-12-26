import { gql } from "@apollo/client";

export const SIGN_IN = gql`
  mutation SignIn($email: String!, $password: String!) {
    signIn(email: $email, password: $password) { token refresh }
  }
`;
export const NOTES = gql`
  query Notes($first: Int) { notes(first: $first) { id title } }
`;
