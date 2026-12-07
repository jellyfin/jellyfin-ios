/**
 * Copyright (c) 2025 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import PropTypes from 'prop-types';
import React, { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Platform, StyleSheet } from 'react-native';
import { Input, ThemeContext } from 'react-native-elements';

import { useStores } from '../hooks/useStores';
import { getIconName } from '../utils/Icons';
import { parseUrl, validateServer } from '../utils/ServerValidator';
import { getTlsMessageValues, isTlsSupported, Tls } from '../utils/Tls';
import { resolveTlsProblem, showError } from '../utils/TlsPrompts';

const sanitizeHost = (url = '') => url.trim();

const ServerInput = React.forwardRef(function ServerInput({
	onError = () => { /* noop */ },
	onSuccess = () => { /* noop */ },
	onHostChange = () => { /* noop */ },
	...props
}, ref) {
	const [ host, setHost ] = useState('');
	const [ isValidating, setIsValidating ] = useState(false);
	const [ isValid, setIsValid ] = useState(true);
	const [ validationMessage, setValidationMessage ] = useState('');

	const { serverStore } = useStores();
	const { t } = useTranslation();
	const { theme } = useContext(ThemeContext);

	const getValidationMessage = validation => t(
		[ `addServer.validation.${validation.message || 'invalid'}`, 'addServer.validation.invalid' ],
		getTlsMessageValues(validation.tlsProblem, t('common.unknown'))
	);

	const onAddServer = async () => {
		console.log('add server', host);
		if (!host) {
			setIsValid(false);
			setValidationMessage(t('addServer.validation.empty'));
			onError();
			return;
		}

		setIsValidating(true);
		setIsValid(true);
		setValidationMessage('');

		// Parse the entered url
		let url;
		try {
			url = parseUrl(host);
			console.log('parsed url', url);
		} catch (err) {
			console.info(err);
			setIsValidating(false);
			setIsValid(false);
			setValidationMessage(t('addServer.validation.invalid'));
			onError();
			return;
		}

		// Validate the server is available
		let validation = await validateServer({ url });

		// Offer to import the certificates the server needs. They are only kept when the server check works.
		let tlsSnapshot = null;
		try {
			while (!validation.isValid && validation.tlsProblem && isTlsSupported()) {
				setValidationMessage(getValidationMessage(validation));
				setIsValid(false);
				if (!tlsSnapshot) {
					tlsSnapshot = await Tls.snapshot(url.href);
				}
				const imported = await resolveTlsProblem(t, url, validation.message, validation.tlsProblem);
				if (!imported) break;
				validation = await validateServer({ url });
			}
		} catch (err) {
			// A failed import (file picker, storage) ends the attempt with the last result
			console.warn('[ServerInput] Certificate import failed', err);
			showError(t, err);
		}

		console.log(`Server is ${validation.isValid ? '' : 'not '}valid`);
		if (!validation.isValid) {
			if (tlsSnapshot) {
				await Tls.restore(url.href, tlsSnapshot).catch(console.warn);
			}
			setIsValidating(false);
			setIsValid(validation.isValid);
			setValidationMessage(getValidationMessage(validation));
			onError();
			return;
		}

		// Save the server details
		serverStore.addServer({ url });
		// Call the success callback
		onSuccess();
	};

	return (
		<Input
			testID='server-input'
			ref={ref}
			inputContainerStyle={{
				...styles.inputContainerStyle,
				backgroundColor: theme.colors.searchBg
			}}
			leftIcon={{
				name: getIconName('globe-outline'),
				type: 'ionicon',
				color: theme.colors.grey3
			}}
			leftIconContainerStyle={styles.leftIconContainerStyle}
			labelStyle={{
				color: theme.colors.grey1
			}}
			placeholderTextColor={theme.colors.grey3}
			rightIcon={isValidating ? <ActivityIndicator /> : null}
			selectionColor={theme.colors.primary}
			autoCapitalize='none'
			autoCorrect={false}
			autoCompleteType='off'
			autoFocus={true}
			keyboardType={Platform.OS === 'ios' ? 'url' : 'default'}
			returnKeyType='go'
			textContentType='URL'
			editable={!isValidating}
			value={host}
			errorMessage={isValid ? null : validationMessage}
			onChangeText={text => {
				const value = sanitizeHost(text);
				setHost(value);
				onHostChange(value);
			}}
			onSubmitEditing={() => onAddServer()}
			{...props}
		/>
	);
});

ServerInput.propTypes = {
	onError: PropTypes.func,
	onSuccess: PropTypes.func,
	onHostChange: PropTypes.func
};

const styles = StyleSheet.create({
	inputContainerStyle: {
		marginTop: 8,
		marginBottom: 12,
		borderRadius: 3,
		borderBottomWidth: 0
	},
	leftIconContainerStyle: {
		marginLeft: 12
	}
});

export default ServerInput;
